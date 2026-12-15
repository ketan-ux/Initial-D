import * as THREE from 'three/webgpu';
import {
	attribute, uniform, vec3, vec4, float, step, mix, normalView, positionViewDirection, smoothstep,
	vertexColor, materialColor
} from 'three/tsl';
import { GeoBuilder } from '../render/GeoBuilder.js';
import { toonMaterial, outlineMaterial, uRimColor, LAYER_OUTLINE, syncToonTwin } from '../render/toon.js';
import { paintLivery, SIDE_Y0, SIDE_Y1, TOP_V0, TOP_V1, PLATE_UV, SWATCH } from './liveries.js';
import { createBlobShadow } from '../render/textures.js';
import { STYLE } from '../render/style.js';
import { carPaintMaterial, carGlassMaterial, wheelMaterial } from '../render/photoreal.js';
import { buildCarBody, shellMaterial } from './CarBody.js';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { clamp, lerp } from '../core/math.js';

// Procedural, cel-shaded JDM car built from loft keyframes in carSpecs.js.
// Local frame: +z forward, +x left, +y up; origin on the ground at mid-wheelbase.

let blobTex = null;

function interpKeys( keys, f ) {

	if ( f <= keys[ 0 ][ 0 ] ) return keys[ 0 ].slice( 1 );
	for ( let i = 0; i < keys.length - 1; i ++ ) {

		const a = keys[ i ], b = keys[ i + 1 ];
		if ( f <= b[ 0 ] ) {

			let t = ( f - a[ 0 ] ) / ( b[ 0 ] - a[ 0 ] );
			t = t * t * ( 3 - 2 * t ) * 0.6 + t * 0.4; // ease between keys for softer curvature
			return a.slice( 1 ).map( ( v, k ) => lerp( v, b[ k + 1 ], t ) );

		}

	}

	return keys[ keys.length - 1 ].slice( 1 );

}

const inRange = ( f, r ) => r && f >= r[ 0 ] && f <= r[ 1 ];

// Centripetal-ish Catmull-Rom subdivision of a 2D profile polyline: `sub`
// points per original segment, end points kept (so creases shared by two
// profiles, like the belt line, stay sharp).
function smoothProfile( pts, sub ) {

	if ( sub <= 1 ) return pts.map( ( p ) => [ p[ 0 ], p[ 1 ] ] );
	const out = [];
	const P = ( i ) => pts[ Math.max( 0, Math.min( pts.length - 1, i ) ) ];
	for ( let i = 0; i < pts.length - 1; i ++ ) {

		const p0 = P( i - 1 ), p1 = P( i ), p2 = P( i + 1 ), p3 = P( i + 2 );
		for ( let k = 0; k < sub; k ++ ) {

			const t = k / sub, t2 = t * t, t3 = t2 * t;
			const f = ( a, b, c, d ) => 0.5 * ( 2 * b + ( - a + c ) * t + ( 2 * a - 5 * b + 4 * c - d ) * t2 + ( - a + 3 * b - 3 * c + d ) * t3 );
			out.push( [ f( p0[ 0 ], p1[ 0 ], p2[ 0 ], p3[ 0 ] ), f( p0[ 1 ], p1[ 1 ], p2[ 1 ], p3[ 1 ] ) ] );

		}

	}

	out.push( [ ...pts[ pts.length - 1 ] ] );
	return out;

}

export class CarModel {

	constructor( spec, liveryIndex = 0, quality ) {

		this.spec = spec;
		this.quality = quality;
		this.root = new THREE.Group();
		this.root.name = `car_${spec.id}`;
		this.chassis = new THREE.Group();
		this.root.add( this.chassis );
		this.midF = spec.frontAxleF + spec.wheelbase / 2;
		this.uniforms = {
			tail: uniform( 0.9 ), brake: uniform( 0 ), reverse: uniform( 0 ), marker: uniform( 1.0 ),
			head: uniform( 0 ), discHeat: uniform( 0 ), wear: uniform( 0 )
		};
		this.popupAngle = 0; // 0 closed .. 1 open
		this.popupTarget = 0;
		this.steer = 0;
		this.wheelSpin = 0;
		this._build( liveryIndex );

	}

	zOf( f ) {

		return this.midF - f;

	}

	setLivery( index ) {

		const old = this.livery;
		this.livery = paintLivery( this.spec, index );
		this.bodyMaterial.map = this.livery;
		this.bodyMaterial.needsUpdate = true;
		for ( const m of [ this.shellMaterial, this.podMaterial ] ) if ( m?.userData.liveryNode ) m.userData.liveryNode.value = this.livery;
		syncToonTwin( this.bodyMaterial ); // VR lite twin, if any
		old?.dispose();

	}

	_build( liveryIndex ) {

		const spec = this.spec;
		const L = spec.length;
		this.livery = paintLivery( spec, liveryIndex );
		const photo = STYLE.photoreal;
		this.bodyMaterial = photo ? carPaintMaterial( this.livery ) : toonMaterial( { map: this.livery, rim: 0.55 } );
		this.glassMaterial = photo ? carGlassMaterial() : makeGlassMaterial();
		this.lightMaterial = makeLightMaterial( this.uniforms );

		const bodyB = new GeoBuilder( { color: false } );
		const glassB = new GeoBuilder( { color: false } );
		const lightB = new GeoBuilder( { color: true, glow: true } ); // glow attr carries the light kind
		const hullB = new GeoBuilder( { color: false } );

		// ---- sample loft sections ---------------------------------------
		const axles = [ spec.frontAxleF, spec.frontAxleF + spec.wheelbase ];
		const rA = spec.wheelRadius * 1.13;
		const fs = [];
		const N = photo ? 120 : 46; // photoreal: smooth body (more sections + profile subdivision)
		const SUB = photo ? 3 : 1;
		for ( let i = 0; i <= N; i ++ ) fs.push( ( i / N ) * L );
		// extra sections around the arches for round wheel openings
		for ( const fa of axles ) for ( let k = - 4; k <= 4; k ++ ) fs.push( fa + ( k / 4 ) * rA * 1.02 );
		fs.sort( ( a, b ) => a - b );
		const uniq = fs.filter( ( v, i ) => i === 0 || v - fs[ i - 1 ] > 0.012 );

		const sections = uniq.map( ( f ) => {

			let [ w0, w1, w2, yb, ybelt, yEdge, yCenter ] = interpKeys( spec.loft, f );
			for ( const fa of axles ) {

				const dz = f - fa;
				if ( Math.abs( dz ) < rA ) {

					const arch = spec.wheelRadius + Math.sqrt( rA * rA - dz * dz ) * 0.98;
					yb = Math.max( yb, arch );

				}

			}

			const y3 = Math.max( ybelt - 0.2, yb + 0.1 );
			const crown = yCenter >= yEdge ? 0.02 : 0;
			const z = this.zOf( f );
			const lower = [
				[ w1 * 0.985, ybelt ], [ w1, y3 ], [ w0, Math.min( yb + 0.07, y3 - 0.02 ) ], [ w0 * 0.9, yb ], [ 0, yb + 0.02 ]
			];
			const upper = [
				[ w1 * 0.985, ybelt ], [ w2, yEdge ], [ w2 * 0.52, lerp( yEdge, yCenter, 0.8 ) + crown ], [ 0, yCenter + crown * 0.5 ]
			];
			return { f, z, lower: smoothProfile( lower, SUB ), upper: smoothProfile( upper, SUB ), w1, ybelt, yEdge, yCenter, w2 };

		} );
		this.sections = sections;

		const sideUV = ( x, y, f ) => {

			const vLocal = clamp( ( y - SIDE_Y0 ) / ( SIDE_Y1 - SIDE_Y0 ), 0, 1 );
			return x >= 0 ? [ f / L, 0.75 + vLocal * 0.25 ] : [ 1 - f / L, 0.5 + vLocal * 0.25 ];

		};

		const topUV = ( x, f ) => [ f / L, TOP_V0 + clamp( ( x + 1 ) / 2, 0, 1 ) * ( TOP_V1 - TOP_V0 ) ];

		// Organic SDF shell (CarBody.js) replaces the loft mesh in both styles;
		// the loft sections above still drive the cockpit and detail metadata.
		this.shell = buildCarBody( spec, this.midF, photo ? 0.018 : 0.028 );
		this.shellMaterial = shellMaterial( { livery: this.livery, sectionTex: this.shell.sectionTex, spec, midF: this.midF }, { photo, toon: toonMaterial } );
		if ( false ) { // legacy loft mesh (kept for reference; superseded by the SDF shell)

		// ---- lower body (shared vertices, smooth) ------------------------
		const lowerRows = [];
		for ( const s of sections ) {

			const ring = [];
			const pts = [ ...s.lower, ...s.lower.slice( 0, - 1 ).reverse().map( ( [ x, y ] ) => [ - x, y ] ) ];
			for ( const [ x, y ] of pts ) {

				const [ u, v ] = sideUV( x === 0 ? 1 : x, y, s.f );
				ring.push( bodyB.vertex( x, y, s.z, u, v ) );

			}

			lowerRows.push( ring );

		}

		for ( let k = 0; k < lowerRows.length - 1; k ++ ) bodyB.stripRows( lowerRows[ k ], lowerRows[ k + 1 ], true );

		// ---- upper body / glass (per-quad split, normals from a smooth temp mesh)
		const upperPts = sections.map( ( s ) => [ ...s.upper, ...s.upper.slice( 0, - 1 ).reverse().map( ( [ x, y ] ) => [ - x, y ] ) ] );
		const M = upperPts[ 0 ].length;
		const tmp = new GeoBuilder( { color: false } );
		const tmpRows = upperPts.map( ( pts, k ) => pts.map( ( [ x, y ] ) => tmp.vertex( x, y, sections[ k ].z ) ) );
		for ( let k = 0; k < tmpRows.length - 1; k ++ ) tmp.stripRows( tmpRows[ k ], tmpRows[ k + 1 ] );
		const tmpGeo = tmp.build();
		const nrm = tmpGeo.attributes.normal;
		const g = spec.glass;
		const pillar = ( f ) => g.pillars.some( ( r ) => inRange( f, r ) );
		for ( let k = 0; k < sections.length - 1; k ++ ) {

			const fc = ( sections[ k ].f + sections[ k + 1 ].f ) / 2;
			for ( let j = 0; j < M - 1; j ++ ) {

				// which segment of the original 3-segment half profile this is
				const half = ( M - 1 ) / 2;
				const orig = Math.floor( ( j < half ? j : M - 2 - j ) / SUB );
				const sideSeg = orig === 0;
				let isGlass = false;
				if ( sideSeg ) isGlass = inRange( fc, g.side ) && ! pillar( fc );
				else isGlass = inRange( fc, g.windshield ) || inRange( fc, g.rear );
				// keep a body-coloured frame around the windshield / rear glass
				if ( ! sideSeg && isGlass && orig === 1 && ( inRange( fc, [ g.windshield[ 0 ], g.windshield[ 0 ] + 0.05 ] ) ) ) isGlass = false;
				const B = isGlass ? glassB : bodyB;
				const quad = [ [ k, j ], [ k + 1, j ], [ k + 1, j + 1 ], [ k, j + 1 ] ];
				const ids = quad.map( ( [ kk, jj ] ) => {

					const [ x, y ] = upperPts[ kk ][ jj ];
					const vi = tmpRows[ kk ][ jj ];
					const [ u, v ] = topUV( x, sections[ kk ].f );
					return B.vertexN( x, y, sections[ kk ].z, u, v, nrm.getX( vi ), nrm.getY( vi ), nrm.getZ( vi ) );

				} );
				B.quad( ids[ 0 ], ids[ 1 ], ids[ 2 ], ids[ 3 ] );

			}

		}

		// ---- end caps -----------------------------------------------------
		for ( const [ idx, dir ] of [ [ 0, 1 ], [ sections.length - 1, - 1 ] ] ) {

			const s = sections[ idx ];
			const ring = [];
			const lowerFull = [ ...s.lower, ...s.lower.slice( 0, - 1 ).reverse().map( ( [ x, y ] ) => [ - x, y ] ) ]; // left belt -> bottom -> right belt
			const upperRev = [ ...s.upper.slice( 1 ), ...s.upper.slice( 1, - 1 ).reverse().map( ( [ x, y ] ) => [ - x, y ] ) ].reverse(); // right edge -> top -> left edge
			for ( const p of [ ...lowerFull, ...upperRev ] ) ring.push( p );
			let cx = 0, cy = 0;
			for ( const [ x, y ] of ring ) {

				cx += x; cy += y;

			}

			cx /= ring.length; cy /= ring.length;
			const [ cu, cv ] = [ SWATCH.grey[ 0 ], SWATCH.grey[ 1 ] ];
			const centre = bodyB.vertexN( cx, cy, s.z, cu, cv, 0, 0, dir );
			const ids = ring.map( ( [ x, y ] ) => {

				const [ u, v ] = topUV( x, s.f );
				return bodyB.vertexN( x, y, s.z, u, v, 0, 0, dir );

			} );
			for ( let i = 0; i < ids.length; i ++ ) {

				const a = ids[ i ], b2 = ids[ ( i + 1 ) % ids.length ];
				// winding chosen so the cap faces outward (dir)
				if ( dir > 0 ) bodyB.tri( centre, b2, a );
				else bodyB.tri( centre, a, b2 );

			}

		}

		// ---- outline hull (single smooth ring) ----------------------------
		const hullRings = sections.map( ( s ) => {

			// bottom centre -> left side up -> roof centre, then mirrored down the right
			const half = [ ...s.lower.slice().reverse(), ...s.upper.slice( 1 ) ];
			return [ ...half, ...half.slice( 1, - 1 ).reverse().map( ( [ x, y ] ) => [ - x, y ] ) ];

		} );
		const hullRows = hullRings.map( ( ring, k ) => ring.map( ( [ x, y ] ) => hullB.vertex( x, y, sections[ k ].z ) ) );
		for ( let k = 0; k < hullRows.length - 1; k ++ ) {

			// close the ring (last -> first) too
			hullB.stripRows( [ ...hullRows[ k ], hullRows[ k ][ 0 ] ], [ ...hullRows[ k + 1 ], hullRows[ k + 1 ][ 0 ] ] );

		}

		for ( const [ k, dir ] of [ [ 0, 1 ], [ hullRows.length - 1, - 1 ] ] ) {

			const ring = hullRings[ k ];
			let cy = 0;
			for ( const p of ring ) cy += p[ 1 ];
			const c = hullB.vertex( 0, cy / ring.length, sections[ k ].z + dir * 0.01 );
			const ids = hullRows[ k ];
			for ( let i = 0; i < ids.length; i ++ ) {

				const a = ids[ i ], b2 = ids[ ( i + 1 ) % ids.length ];
				if ( dir > 0 ) hullB.tri( c, a, b2 );
				else hullB.tri( c, b2, a );

			}

		}

		}

		// ---- details seated on the curved shell: plates, lamps, grille,
		// mirrors, spoiler, exhaust, trims -----------------------------------
		this._detailsSDF( bodyB, lightB, sections );

		const body = new THREE.Mesh( this.shell.geometry, this.shellMaterial );
		body.name = 'body';
		body.castShadow = true;
		body.receiveShadow = photo;
		this.body = body;
		const trim = new THREE.Mesh( bodyB.build(), this.bodyMaterial );
		trim.name = 'trim';
		trim.castShadow = true;
		// windows are painted on the shell; this group only exists so the
		// cockpit view can toggle "glass" like before
		const glass = new THREE.Group();
		glass.name = 'glass';
		this.glass = glass;
		const lights = new THREE.Mesh( lightB.build(), this.lightMaterial );
		lights.name = 'lights';
		this.lights = lights;
		this.chassis.add( body, trim, glass, lights );
		this.doorMirrors = new THREE.Mesh( this._mirrorGeo, this.bodyMaterial );
		this.doorMirrors.name = 'doorMirrors';
		this.chassis.add( this.doorMirrors );

		if ( this.quality.outlines ) {

			const hullGeo = this.shell.geometry;
			// ensure outward normals for the inverted hull
			const outline = new THREE.Mesh( hullGeo, outlineMaterial( 0.022 ) );
			outline.name = 'outline';
			outline.layers.set( LAYER_OUTLINE );
			this.outline = outline;
			this.chassis.add( outline );

		}

		this._buildPopups();
		this._buildWheels();
		this._buildShadow();

	}

	_details( bodyB, lightB, sections ) {

		const spec = this.spec;
		const L = spec.length;
		const sw = ( name ) => ( { uv: SWATCH[ name ] } );
		const box = ( w, h, d ) => new THREE.BoxGeometry( w, h, d );
		const m = ( x, y, z, rx = 0, ry = 0, rz = 0 ) => new THREE.Matrix4().compose(
			new THREE.Vector3( x, y, z ), new THREE.Quaternion().setFromEuler( new THREE.Euler( rx, ry, rz ) ), new THREE.Vector3( 1, 1, 1 ) );
		const secAt = ( f ) => {

			let best = sections[ 0 ];
			for ( const s of sections ) if ( Math.abs( s.f - f ) < Math.abs( best.f - f ) ) best = s;
			return best;

		};

		const front = secAt( 0.02 ), rear = secAt( L - 0.02 );
		const zF = this.zOf( 0 ), zR = this.zOf( L );
		// bumpers (black lower lip + grille slot)
		bodyB.addGeometry( box( front.w1 * 2 * 0.92, 0.12, 0.12 ), m( 0, 0.3, zF - 0.02 ), sw( 'black' ) );
		bodyB.addGeometry( box( front.w1 * 1.1, 0.07, 0.03 ), m( 0, 0.43, zF + 0.01 ), sw( 'grille' ) );
		bodyB.addGeometry( box( rear.w1 * 2 * 0.95, 0.12, 0.12 ), m( 0, 0.36, zR + 0.03 ), sw( 'black' ) );
		// number plates (front + rear) sample the plate region of the livery
		const plate = new THREE.PlaneGeometry( 0.34, 0.17 );
		const plateUV = ( u, v ) => [ PLATE_UV.u0 + u * ( PLATE_UV.u1 - PLATE_UV.u0 ), PLATE_UV.v0 + v * ( PLATE_UV.v1 - PLATE_UV.v0 ) ];
		bodyB.addGeometry( plate, m( 0, 0.36, zF + 0.05 ), { uvRemap: plateUV } );
		bodyB.addGeometry( plate, m( 0, 0.52, zR - 0.025, 0, Math.PI, 0 ), { uvRemap: plateUV } );
		// side mirrors on the doors
		// door mirrors: their own small mesh so the cabin view can hide them
		// (the cockpit has its own working mirrors in the same spot)
		const fm = spec.glass.side[ 0 ] + 0.12;
		const sm = secAt( fm );
		const mirB = new GeoBuilder( { color: false } );
		for ( const s of [ 1, - 1 ] ) {

			mirB.addGeometry( box( 0.16, 0.1, 0.16 ), m( s * ( sm.w1 + 0.06 ), sm.ybelt + 0.1, this.zOf( fm ) ), sw( 'black' ) );

		}

		this._mirrorGeo = mirB.build();

		// spoiler
		if ( spec.spoiler === 'trunk' ) {

			// notchback: ducktail lip on the trunk lid edge
			const sp = secAt( L - 0.1 );
			bodyB.addGeometry( box( 1.3, 0.04, 0.16 ), m( 0, sp.yCenter + 0.025, this.zOf( L - 0.12 ), 0.2 ), sw( 'black' ) );

		} else if ( spec.spoiler === 'wing' ) {

			const sp = secAt( L - 0.25 );
			for ( const s of [ 1, - 1 ] ) bodyB.addGeometry( box( 0.05, 0.16, 0.1 ), m( s * 0.55, sp.yCenter + 0.08, this.zOf( L - 0.22 ) ), sw( 'black' ) );
			bodyB.addGeometry( box( 1.5, 0.035, 0.3 ), m( 0, sp.yCenter + 0.17, this.zOf( L - 0.24 ), - 0.08 ), { uvRemap: ( u, v ) => [ 0.92 + u * 0.06, TOP_V0 + 0.2 + v * 0.05 ] } );

		} else {

			const sp = secAt( spec.glass.rear[ 0 ] );
			bodyB.addGeometry( box( 1.12, 0.03, 0.14 ), m( 0, sp.yCenter + 0.03, this.zOf( spec.glass.rear[ 0 ] - 0.05 ), 0.15 ), sw( 'black' ) );

		}

		// exhaust tip
		bodyB.addGeometry( new THREE.CylinderGeometry( 0.045, 0.045, 0.16, 8 ).rotateX( Math.PI / 2 ), m( - 0.45, 0.26, zR - 0.03 ), sw( 'chrome' ) );

		// ---- lights (glow attribute = kind: 0 marker, 1 tail, 2 brake, 3 reverse) ----
		const lamp = ( geo, mat, hex, kind ) => {

			lightB.setColor( hex ).setGlow( kind );
			lightB.addGeometry( geo, mat );

		};

		const tailY = spec.tail.y;
		if ( spec.tail.style === 'bar' ) {

			for ( const s of [ 1, - 1 ] ) {

				lamp( box( 0.5, spec.tail.h, 0.03 ), m( s * 0.46, tailY, zR - 0.005 ), 0xff2a3a, 1 );
				lamp( box( 0.16, spec.tail.h * 0.9, 0.032 ), m( s * 0.15, tailY, zR - 0.006 ), 0xffffff, 3 );
				lamp( box( 0.3, spec.tail.h * 0.6, 0.034 ), m( s * 0.52, tailY, zR - 0.007 ), 0xff3b2a, 2 );

			}

		} else {

			for ( const s of [ 1, - 1 ] ) for ( let k = 0; k < 3; k ++ ) {

				const disc = new THREE.CylinderGeometry( 0.075, 0.075, 0.03, 14 ).rotateX( Math.PI / 2 );
				lamp( disc, m( s * ( 0.28 + k * 0.17 ), tailY, zR - 0.01 ), k === 0 ? 0xffffff : 0xff2a3a, k === 0 ? 3 : ( k === 2 ? 2 : 1 ) );

			}

		}

		// front turn signals / markers (amber)
		for ( const s of [ 1, - 1 ] ) lamp( box( 0.2, 0.06, 0.03 ), m( s * ( front.w1 * 0.7 ), 0.4, zF + 0.01 ), 0xffa020, 0 );
		// high-mount brake light
		lamp( box( 0.3, 0.03, 0.02 ), m( 0, secAt( spec.glass.rear[ 1 ] ).yCenter + 0.02, this.zOf( spec.glass.rear[ 1 ] ) ), 0xff2a3a, 2 );

	}

	// Details seated on the SDF shell by ray-marching onto its surface and
	// orienting each part to the local normal: number plates, grille, lamps,
	// door mirrors, spoiler, exhaust, and (photoreal) handles, wipers, antenna.
	_detailsSDF( bodyB, lightB, sections ) {

		const spec = this.spec, L = spec.length, S = this.shell, g = spec.glass;
		const photo = STYLE.photoreal;
		const V = ( x, y, z ) => new THREE.Vector3( x, y, z );
		const sw = ( name ) => ( { uv: SWATCH[ name ] } );
		const secAt = ( f ) => sections.reduce( ( a, s ) => ( Math.abs( s.f - f ) < Math.abs( a.f - f ) ? s : a ), sections[ 0 ] );
		const zF = this.zOf( 0 ), zR = this.zOf( L );
		const front = ( x, y ) => S.raycast( V( x, y, zF + 0.6 ), V( 0, 0, - 1 ), 1.6 );
		const rear = ( x, y ) => S.raycast( V( x, y, zR - 0.6 ), V( 0, 0, 1 ), 1.6 );
		const side = ( sd, y, f ) => S.raycast( V( sd * 1.4, y, this.zOf( f ) ), V( - sd, 0, 0 ), 1.6 );
		const top = ( x, f ) => S.raycast( V( x, 2.2, this.zOf( f ) ), V( 0, - 1, 0 ), 2.2 );
		const up = V( 0, 1, 0 );
		// matrix: +Z of the part along the surface normal, kept upright
		const seat = ( hit, out = 0, sx = 1 ) => {

			const z = hit.normal.clone();
			let x = new THREE.Vector3().crossVectors( up, z );
			if ( x.lengthSq() < 1e-6 ) x.set( 1, 0, 0 );
			x.normalize();
			const y = new THREE.Vector3().crossVectors( z, x );
			const m = new THREE.Matrix4().makeBasis( x.multiplyScalar( sx ), y, z );
			return m.setPosition( hit.point.clone().addScaledVector( hit.normal, out ) );

		};

		const rb = ( w, h, d, r ) => new RoundedBoxGeometry( w, h, d, 2, Math.min( r, w / 2 - 1e-3, h / 2 - 1e-3, d / 2 - 1e-3 ) );
		const plateUV = ( u, v ) => [ PLATE_UV.u0 + u * ( PLATE_UV.u1 - PLATE_UV.u0 ), PLATE_UV.v0 + v * ( PLATE_UV.v1 - PLATE_UV.v0 ) ];
		const lamp = ( geo, m, hex, kind ) => {

			lightB.setColor( hex ).setGlow( kind );
			lightB.addGeometry( geo, m );

		};

		// number plates on a dark backing
		for ( const [ hit, out ] of [ [ front( 0, 0.36 ), 0.012 ], [ rear( 0, 0.52 ), 0.012 ] ] ) {

			if ( ! hit ) continue;
			bodyB.addGeometry( rb( 0.36, 0.19, 0.02, 0.008 ), seat( hit, 0.004 ), sw( 'black' ) );
			bodyB.addGeometry( new THREE.PlaneGeometry( 0.34, 0.17 ), seat( hit, out + 0.004 ), { uvRemap: plateUV } );

		}

		// grille: a dark recessed slot (pop-up cars) or intake, chrome slats
		const gh = front( 0, spec.popup ? 0.46 : 0.42 );
		if ( gh ) {

			const fw = secAt( 0.05 ).w1;
			bodyB.addGeometry( rb( fw * ( spec.popup ? 1.1 : 0.7 ), spec.popup ? 0.05 : 0.1, 0.03, 0.012 ), seat( gh, 0.002 ), sw( 'grille' ) );
			if ( photo ) for ( let k = - 1; k <= 1; k ++ ) bodyB.addGeometry( rb( fw * ( spec.popup ? 1.05 : 0.66 ), 0.008, 0.012, 0.003 ), seat( gh, 0.014 ).multiply( new THREE.Matrix4().makeTranslation( 0, k * ( spec.popup ? 0.014 : 0.03 ), 0 ) ), sw( 'chrome' ) );

		}

		// tail lamps
		const tailY = spec.tail.y;
		for ( const sd of [ 1, - 1 ] ) {

			if ( spec.tail.style === 'bar' ) {

				const h0 = rear( sd * 0.46, tailY ), h1 = rear( sd * 0.15, tailY ), h2 = rear( sd * 0.56, tailY );
				if ( h0 ) lamp( rb( 0.5, spec.tail.h, 0.03, 0.012 ), seat( h0, - 0.006 ), 0xff2a3a, 1 );
				if ( h1 ) lamp( rb( 0.16, spec.tail.h * 0.9, 0.03, 0.01 ), seat( h1, - 0.004 ), 0xffffff, 3 );
				if ( h2 ) lamp( rb( 0.28, spec.tail.h * 0.6, 0.03, 0.01 ), seat( h2, - 0.002 ), 0xff3b2a, 2 );

			} else {

				for ( let k = 0; k < 3; k ++ ) {

					const h = rear( sd * ( 0.28 + k * 0.17 ), tailY );
					if ( h ) lamp( new THREE.CylinderGeometry( 0.075, 0.075, 0.03, 24 ).rotateX( Math.PI / 2 ), seat( h, - 0.004 ), k === 0 ? 0xffffff : 0xff2a3a, k === 0 ? 3 : ( k === 2 ? 2 : 1 ) );

				}

			}

			// amber front corner lamps
			const fm = front( sd * secAt( 0.05 ).w1 * 0.72, 0.4 );
			if ( fm ) lamp( rb( 0.2, 0.06, 0.03, 0.012 ), seat( fm, - 0.004 ), 0xffa020, 0 );
			// side markers
			const smh = side( sd, secAt( 0.35 ).ybelt - 0.12, 0.35 );
			if ( smh ) lamp( rb( 0.1, 0.035, 0.016, 0.008 ), seat( smh, - 0.002 ), 0xffa020, 0 );

		}

		// high-mount brake light at the top of the rear glass
		const hm = top( 0, g.rear[ 1 ] - 0.04 );
		if ( hm ) lamp( rb( 0.3, 0.03, 0.025, 0.01 ), seat( hm, 0.004 ), 0xff2a3a, 2 );

		// door mirrors: aero housing on a short stalk
		const fmir = g.side[ 0 ] + 0.12;
		const sm = secAt( fmir );
		const mirB = new GeoBuilder( { color: false } );
		for ( const sd of [ 1, - 1 ] ) {

			const h = side( sd, sm.ybelt + 0.06, fmir );
			if ( ! h ) continue;
			const p = h.point;
			const housing = new THREE.SphereGeometry( 1, 18, 12 ).scale( 0.07, 0.05, 0.08 );
			mirB.addGeometry( housing, new THREE.Matrix4().makeTranslation( p.x + sd * 0.08, p.y + 0.02, p.z - 0.01 ), sw( 'black' ) );
			mirB.addGeometry( new THREE.CylinderGeometry( 0.012, 0.016, 0.08, 10 ).rotateZ( Math.PI / 2 ), new THREE.Matrix4().makeTranslation( p.x + sd * 0.035, p.y + 0.012, p.z ), sw( 'black' ) );

		}

		this._mirrorGeo = mirB.build();

		// spoiler
		if ( spec.spoiler === 'wing' ) {

			const h = top( 0, L - 0.25 );
			if ( h ) {

				const y = h.point.y;
				for ( const sd of [ 1, - 1 ] ) bodyB.addGeometry( rb( 0.05, 0.17, 0.12, 0.015 ), new THREE.Matrix4().makeTranslation( sd * 0.55, y + 0.08, h.point.z ), sw( 'black' ) );
				bodyB.addGeometry( rb( 1.5, 0.035, 0.3, 0.015 ), new THREE.Matrix4().makeRotationX( - 0.08 ).setPosition( 0, y + 0.17, h.point.z - 0.02 ), { uvRemap: ( u, v ) => [ 0.92 + u * 0.06, TOP_V0 + 0.2 + v * 0.05 ] } );

			}

		} else {

			const f = spec.spoiler === 'trunk' ? L - 0.12 : g.rear[ 0 ] - 0.05;
			const h = top( 0, f );
			if ( h ) bodyB.addGeometry( rb( spec.spoiler === 'trunk' ? 1.3 : 1.12, 0.035, 0.15, 0.015 ), seat( h, 0.012 ).multiply( new THREE.Matrix4().makeRotationX( - Math.PI / 2 + 0.2 ) ), sw( 'black' ) );

		}

		// exhaust tip with a dark bore
		const eh = rear( - 0.45, 0.27 );
		if ( eh ) {

			bodyB.addGeometry( new THREE.CylinderGeometry( 0.045, 0.045, 0.16, 20, 1, true ).rotateX( Math.PI / 2 ), seat( eh, 0.02 ), sw( 'chrome' ) );
			bodyB.addGeometry( new THREE.CircleGeometry( 0.042, 20 ), seat( eh, 0.06 ), sw( 'rubber' ) );

		}

		if ( ! photo ) return;
		// door handles under the belt line, chrome pull in a dark recess
		const fh = ( g.pillars[ 1 ] ? g.pillars[ 1 ][ 0 ] : g.side[ 0 ] + 0.9 ) - 0.14;
		const shd = secAt( fh );
		for ( const sd of [ 1, - 1 ] ) {

			const h = side( sd, shd.ybelt - 0.09, fh );
			if ( ! h ) continue;
			bodyB.addGeometry( rb( 0.17, 0.045, 0.012, 0.01 ), seat( h, - 0.002 ), sw( 'black' ) );
			bodyB.addGeometry( rb( 0.14, 0.018, 0.016, 0.006 ), seat( h, 0.006 ), sw( 'chrome' ) );

		}

		// wipers parked at the base of the windshield
		for ( const [ x0, x1 ] of [ [ - 0.6, - 0.04 ], [ 0.06, 0.62 ] ] ) {

			const a = top( x0, g.windshield[ 0 ] + 0.06 ), b = top( x1, g.windshield[ 0 ] + 0.1 );
			if ( ! a || ! b ) continue;
			const pa = a.point.addScaledVector( a.normal, 0.012 ), pb = b.point.addScaledVector( b.normal, 0.012 );
			const len = pa.distanceTo( pb );
			const q = new THREE.Quaternion().setFromUnitVectors( V( 1, 0, 0 ), pb.clone().sub( pa ).normalize() );
			bodyB.addGeometry( rb( len, 0.012, 0.02, 0.005 ), new THREE.Matrix4().compose( pa.clone().add( pb ).multiplyScalar( 0.5 ), q, V( 1, 1, 1 ) ), sw( 'black' ) );

		}

		// antenna on the left front fender, raked back
		const ah = top( secAt( g.windshield[ 0 ] - 0.1 ).w1 * 0.88, g.windshield[ 0 ] - 0.1 );
		if ( ah ) {

			const a0 = ah.point;
			const a1 = a0.clone().add( V( 0, 0.62, - 0.3 ) );
			const q = new THREE.Quaternion().setFromUnitVectors( V( 0, 1, 0 ), a1.clone().sub( a0 ).normalize() );
			bodyB.addGeometry( new THREE.CylinderGeometry( 0.0025, 0.004, a0.distanceTo( a1 ), 6 ), new THREE.Matrix4().compose( a0.clone().add( a1 ).multiplyScalar( 0.5 ), q, V( 1, 1, 1 ) ), sw( 'chrome' ) );

		}

	}

	// Photoreal detail pass: window seals and belt mouldings, wipers, door
	// handles, antenna, grille slats, exhaust bore, side markers, underbody.
	_photoDetails( bodyB, lightB, sections ) {

		const spec = this.spec, g = spec.glass;
		const sw = ( name ) => ( { uv: SWATCH[ name ] } );
		const secAt = ( f ) => sections.reduce( ( a, s ) => ( Math.abs( s.f - f ) < Math.abs( a.f - f ) ? s : a ), sections[ 0 ] );
		const fwd = new THREE.Vector3( 0, 0, 1 );
		const bar = ( a, b, w, h, name, B = bodyB ) => {

			const len = a.distanceTo( b );
			if ( len < 1e-4 ) return;
			const q = new THREE.Quaternion().setFromUnitVectors( fwd, b.clone().sub( a ).normalize() );
			const mm = new THREE.Matrix4().compose( a.clone().add( b ).multiplyScalar( 0.5 ), q, new THREE.Vector3( 1, 1, 1 ) );
			B.addGeometry( new THREE.BoxGeometry( w, h, len ), mm, sw( name ) );

		};

		const sideSecs = sections.filter( ( s ) => inRange( s.f, g.side ) );
		for ( const side of [ 1, - 1 ] ) {

			for ( let k = 0; k < sideSecs.length - 1; k ++ ) {

				const a = sideSecs[ k ], b = sideSecs[ k + 1 ];
				// chrome belt moulding under the side glass
				bar( new THREE.Vector3( side * ( a.w1 * 0.985 + 0.006 ), a.ybelt + 0.004, a.z ), new THREE.Vector3( side * ( b.w1 * 0.985 + 0.006 ), b.ybelt + 0.004, b.z ), 0.012, 0.018, 'chrome' );
				// black rubber seal along the roof edge
				bar( new THREE.Vector3( side * ( a.w2 + 0.004 ), a.yEdge, a.z ), new THREE.Vector3( side * ( b.w2 + 0.004 ), b.yEdge, b.z ), 0.012, 0.016, 'rubber' );

			}

			// door handle: chrome pull in a dark recess, just under the belt line
			const fh = ( g.pillars[ 1 ] ? g.pillars[ 1 ][ 0 ] : g.side[ 0 ] + 0.9 ) - 0.12;
			const sh = secAt( fh );
			const hx = side * ( sh.w1 + 0.004 );
			bodyB.addGeometry( new THREE.BoxGeometry( 0.012, 0.04, 0.16 ), new THREE.Matrix4().makeTranslation( hx, sh.ybelt - 0.09, sh.z ), sw( 'black' ) );
			bodyB.addGeometry( new THREE.BoxGeometry( 0.016, 0.016, 0.13 ), new THREE.Matrix4().makeTranslation( hx + side * 0.006, sh.ybelt - 0.085, sh.z ), sw( 'chrome' ) );
			// amber side marker on the front fender
			const sm = secAt( 0.35 );
			lightB.setColor( 0xffa020 ).setGlow( 0 );
			lightB.addGeometry( new THREE.BoxGeometry( 0.012, 0.035, 0.1 ), new THREE.Matrix4().makeTranslation( side * ( sm.w1 + 0.003 ), sm.ybelt - 0.12, sm.z ) );

		}

		// wipers parked at the base of the windshield
		const ws = secAt( g.windshield[ 0 ] + 0.07 );
		const hAt = ( x ) => lerp( ws.yCenter, ws.yEdge, Math.min( 1, Math.abs( x ) / Math.max( ws.w2, 0.1 ) ) ) + 0.025;
		for ( const [ x0, x1 ] of [ [ - 0.62, - 0.02 ], [ 0.04, 0.64 ] ] ) {

			bar( new THREE.Vector3( x0, hAt( x0 ), ws.z - 0.01 ), new THREE.Vector3( x1, hAt( x1 ) + 0.01, ws.z + 0.03 ), 0.02, 0.012, 'black' );

		}

		// antenna on the left front fender, raked back
		const sa = secAt( g.windshield[ 0 ] - 0.12 );
		const ab = new THREE.Vector3( sa.w1 * 0.9, sa.ybelt + 0.02, sa.z );
		bar( ab, ab.clone().add( new THREE.Vector3( 0, 0.62, - 0.32 ) ), 0.006, 0.006, 'chrome' );
		// grille slats + exhaust bore
		const zF = this.zOf( 0 ), zR = this.zOf( spec.length );
		const front = secAt( 0.02 );
		for ( let k = 0; k < 3; k ++ ) bodyB.addGeometry( new THREE.BoxGeometry( front.w1 * 1.0, 0.008, 0.02 ), new THREE.Matrix4().makeTranslation( 0, 0.41 + k * 0.018, zF + 0.025 ), sw( 'chrome' ) );
		bodyB.addGeometry( new THREE.CylinderGeometry( 0.034, 0.034, 0.02, 12 ).rotateX( Math.PI / 2 ), new THREE.Matrix4().makeTranslation( - 0.45, 0.26, zR - 0.112 ), sw( 'rubber' ) );
		// underbody pan (no see-through from low cameras)
		const mid = secAt( spec.length / 2 );
		bodyB.addGeometry( new THREE.BoxGeometry( mid.w1 * 1.8, 0.02, spec.length * 0.86 ), new THREE.Matrix4().makeTranslation( 0, 0.24, this.zOf( spec.length / 2 ) ), sw( 'rubber' ) );

	}

	// Fixed projector headlamps (S13): slim lenses in the nose fascia either
	// side of a narrow grille. Same glow kind as the pop-up lenses.
	_buildFixedLamps() {

		const spec = this.spec, hl = spec.headlamps;
		const [ , w1, , , ybelt, yEdge ] = interpKeys( spec.loft, 0.03 );
		const zF = this.zOf( 0.035 );
		const y = ( ybelt + yEdge ) / 2 - 0.01;
		const b = new GeoBuilder( { color: true, glow: true } );
		for ( const s of [ 1, - 1 ] ) {

			const x = s * Math.min( hl.x, w1 - hl.w / 2 - 0.02 );
			// seat the lamp cluster on the curved nose
			const hit = this.shell.raycast( new THREE.Vector3( x, y, zF + 0.6 ), new THREE.Vector3( 0, 0, - 1 ), 1.6 );
			const zs = hit ? hit.point.z : zF;
			const RB = ( w, h, d ) => new RoundedBoxGeometry( w, h, d, 2, Math.min( 0.012, h / 2 - 1e-3 ) );
			b.setColor( 0x15141a ).setGlow( 0 );
			b.addGeometry( RB( hl.w + 0.03, hl.h + 0.03, 0.05 ), new THREE.Matrix4().makeTranslation( x, y, zs - 0.012 ) );
			b.setColor( 0xfff4d6 ).setGlow( 4 );
			b.addGeometry( RB( hl.w * 0.55, hl.h, 0.05 ), new THREE.Matrix4().makeTranslation( x + s * hl.w * 0.18, y, zs - 0.004 ) );
			b.addGeometry( RB( hl.w * 0.3, hl.h * 0.8, 0.05 ), new THREE.Matrix4().makeTranslation( x - s * hl.w * 0.28, y, zs - 0.005 ) );

		}

		this.chassis.add( new THREE.Mesh( b.build(), this.lightMaterial ) );
		this.popups = new THREE.Group(); // keeps update() uniform for both lamp types
		this.chassis.add( this.popups );
		this.popupClosed = 0;
		this.headAnchors = [ 1, - 1 ].map( ( s ) => {

			const o = new THREE.Object3D();
			o.position.set( s * hl.x, y, zF + 0.04 );
			this.chassis.add( o );
			return o;

		} );

	}

	_buildPopups() {

		if ( ! this.spec.popup ) return this._buildFixedLamps();
		const spec = this.spec, pu = spec.popup;
		const sec = this.sections.reduce( ( a, s ) => ( Math.abs( s.f - pu.f - pu.d ) < Math.abs( a.f - pu.f - pu.d ) ? s : a ), this.sections[ 0 ] );
		// hood surface height at the pod's lateral position, front and rear edge
		const hoodY = ( f ) => {

			const [ , , w2, , , yEdge, yCenter ] = interpKeys( spec.loft, f );
			const t = clamp( pu.x / Math.max( w2, 0.01 ), 0, 1 );
			return lerp( yCenter, yEdge, t * t );

		};

		void sec;
		// seat the closed pods on the real (SDF) hood: ray down onto the shell
		// for the height, the fore-aft slope (chord rear -> front edge) and the
		// cross-car crown (roll, baked into each pod), loft keys as fallback
		const down = new THREE.Vector3( 0, - 1, 0 ), o = new THREE.Vector3();
		const surf = ( x, f ) => {

			const hit = this.shell?.raycast( o.set( x, 2.5, this.zOf( f ) ), down, 3 );
			return hit ? hit.point.y : hoodY( f );

		};
		const fMid = pu.f + pu.d / 2;
		const hingeY = surf( pu.x, pu.f + pu.d ) + 0.003;
		const hingeZ = this.zOf( pu.f + pu.d );
		this.popupClosed = Math.atan2( surf( pu.x, pu.f ) - surf( pu.x, pu.f + pu.d ), pu.d ); // follow hood slope
		const rollOf = ( x ) => Math.atan2( surf( x + pu.w / 2, fMid ) - surf( x - pu.w / 2, fMid ), pu.w );
		this.popups = new THREE.Group();
		this.popups.position.set( 0, hingeY, hingeZ );
		this.chassis.add( this.popups );
		const lidB = new GeoBuilder( { color: false } );
		const lensB = new GeoBuilder( { color: true, glow: true } );
		const h = 0.1;
		const lensGeo = popupLensGeometry( pu.w * 0.8, pu.d * 0.72 );
		for ( const s of [ 1, - 1 ] ) {

			const x = s * pu.x;
			// pod frame: on the hinge line at x, rolled to the hood crown
			const pod = new THREE.Matrix4().makeTranslation( x, 0, 0 ).multiply( new THREE.Matrix4().makeRotationZ( rollOf( x ) ) );
			const at = ( y ) => pod.clone().multiply( new THREE.Matrix4().makeTranslation( 0, y, pu.d / 2 ) );
			// housing (rounded box hinged at its rear-top edge, local +z forward)
			const housing = new RoundedBoxGeometry( pu.w, h, pu.d, 3, 0.014 );
			const mm = at( - h / 2 );
			// top face samples the livery top band at the hood position
			lidB.addGeometry( housing, mm, {
				uvRemap: ( u, v ) => [ ( pu.f + ( 1 - v ) * pu.d ) / spec.length, TOP_V0 + ( ( x + 1 ) / 2 ) * ( TOP_V1 - TOP_V0 ) ]
			} );
			// lamp face on the underside (forward once the pod stands up): matte
			// black bezel, a bright chrome reflector rim, then a domed
			// rounded-rectangle sealed-beam lens with prism flutes
			const face = at( - h - 0.002 );
			lensB.setColor( 0x0b0b0d ).setGlow( 0 );
			lensB.addGeometry( new RoundedBoxGeometry( pu.w * 0.95, 0.006, pu.d * 0.9, 2, 0.003 ), face );
			lensB.setColor( 0xb8bcc4 ).setGlow( 0 );
			lensB.addGeometry( popupLensGeometry( pu.w * 0.86, pu.d * 0.78, 0 ), at( - h - 0.0055 ) );
			// glow is the light-type id (4 = headlamp); brightness rides on colour
			lensB.setGlow( 4 );
			const lensCol = new THREE.Color( 0xfff1da ), shaded = new THREE.Color();
			lensB.addGeometry( lensGeo, at( - h - 0.0065 ), {
				colorFn: ( v, i ) => shaded.copy( lensCol ).multiplyScalar( lensGeo.attributes.shade.getX( i ) )
			} );
			lensB.setColor( 0x0b0b0d ).setGlow( 0 );

		}

		// lids paint with the shell's projected livery, sampled where each
		// vertex sits on the hood when the pods are closed, so a closed pod is
		// indistinguishable from the bonnet around it (and the paint stays on
		// the lid as it flips up)
		const lidGeo = lidB.build();
		const closed = new THREE.Matrix4().compose( new THREE.Vector3( 0, hingeY, hingeZ ),
			new THREE.Quaternion().setFromAxisAngle( new THREE.Vector3( 1, 0, 0 ), - this.popupClosed ), new THREE.Vector3( 1, 1, 1 ) );
		const lp = lidGeo.attributes.position;
		const sp = new Float32Array( lp.count * 3 ), tv = new THREE.Vector3();
		for ( let i = 0; i < lp.count; i ++ ) tv.fromBufferAttribute( lp, i ).applyMatrix4( closed ).toArray( sp, i * 3 );
		lidGeo.setAttribute( 'shellPos', new THREE.BufferAttribute( sp, 3 ) );
		this.podMaterial = shellMaterial( {
			livery: this.livery, sectionTex: this.shell.sectionTex, spec, midF: this.midF,
			// top-view paint everywhere: the lids' rounded edges must not pick
			// up the fender-side colour where they meet the crowned hood
			posNode: attribute( 'shellPos', 'vec3' ), nrmNode: vec3( 0, 1, 0 )
		}, { photo: STYLE.photoreal, toon: toonMaterial } );
		const lid = new THREE.Mesh( lidGeo, this.podMaterial );
		const lens = new THREE.Mesh( lensB.build(), this.lightMaterial );
		this.popups.add( lid, lens );
		// headlight anchors for spotlights (in pod space)
		this.headAnchors = [ 1, - 1 ].map( ( s ) => {

			const o = new THREE.Object3D();
			o.position.set( s * pu.x, - h, pu.d * 0.5 );
			this.popups.add( o );
			return o;

		} );

	}

	_buildWheels() {

		const spec = this.spec;
		const r = spec.wheelRadius, w = spec.tireWidth;
		const b = new GeoBuilder( { color: true, glow: true } );
		// tyre: lathe profile for a rounded sidewall
		const prof = [];
		for ( let i = 0; i <= 8; i ++ ) {

			const a = - Math.PI / 2 + ( i / 8 ) * Math.PI;
			prof.push( new THREE.Vector2( r - 0.045 + Math.cos( a ) * 0.045, Math.sin( a ) * w * 0.5 ) );

		}

		const tyre = new THREE.LatheGeometry( [ new THREE.Vector2( r * 0.66, - w * 0.5 ), ...prof, new THREE.Vector2( r * 0.66, w * 0.5 ) ], 20 );
		tyre.rotateZ( Math.PI / 2 );
		b.setColor( 0x1c1a21 ).setGlow( - 1 ); // glow -1 marks tyre rubber (wear tint)
		b.addGeometry( tyre, null );
		// brake disc (glows when hot)
		const disc = new THREE.CylinderGeometry( r * 0.62, r * 0.62, 0.025, 18 ).rotateZ( Math.PI / 2 );
		b.setColor( 0x4d4a55 ).setGlow( 1 ); // steel; glows orange when hot
		b.addGeometry( disc, new THREE.Matrix4().makeTranslation( - w * 0.18, 0, 0 ) );
		b.setGlow( 0 );
		// rim face + spokes
		b.setColor( spec.rimColor );
		const face = new THREE.CylinderGeometry( r * 0.66, r * 0.66, 0.03, 20, 1, true ).rotateZ( Math.PI / 2 );
		b.addGeometry( face, new THREE.Matrix4().makeTranslation( w * 0.42, 0, 0 ) );
		const hub = new THREE.CylinderGeometry( r * 0.16, r * 0.18, 0.06, 10 ).rotateZ( Math.PI / 2 );
		b.addGeometry( hub, new THREE.Matrix4().makeTranslation( w * 0.42, 0, 0 ) );
		const spokes = { spoke5: 5, spoke6: 6 }[ spec.rimStyle ] ?? 8;
		for ( let i = 0; i < spokes; i ++ ) {

			const a = ( i / spokes ) * Math.PI * 2;
			const sp = new THREE.BoxGeometry( 0.03, r * 0.5, spokes <= 6 ? 0.07 : 0.035 );
			const mm = new THREE.Matrix4().makeRotationX( a ).premultiply( new THREE.Matrix4().makeTranslation( w * 0.44, 0, 0 ) )
				.multiply( new THREE.Matrix4().makeTranslation( 0, r * 0.38, 0 ) );
			b.addGeometry( sp, mm );

		}

		const ring = new THREE.TorusGeometry( r * 0.64, 0.018, 4, 20 ).rotateY( Math.PI / 2 );
		b.addGeometry( ring, new THREE.Matrix4().makeTranslation( w * 0.45, 0, 0 ) );
		const photo = STYLE.photoreal;
		if ( photo ) {

			// lug nuts + centre cap
			b.setColor( 0xb9bcc6 );
			for ( let i = 0; i < 4; i ++ ) {

				const a = ( i / 4 ) * Math.PI * 2 + 0.4;
				b.addGeometry( new THREE.CylinderGeometry( 0.011, 0.012, 0.03, 6 ).rotateZ( Math.PI / 2 ), new THREE.Matrix4().makeTranslation( w * 0.47, Math.cos( a ) * r * 0.1, Math.sin( a ) * r * 0.1 ) );

			}

			b.setColor( 0x2a2a30 );
			b.addGeometry( new THREE.CylinderGeometry( r * 0.07, r * 0.08, 0.012, 14 ).rotateZ( Math.PI / 2 ), new THREE.Matrix4().makeTranslation( w * 0.48, 0, 0 ) );

		}

		const geo = b.build();

		const mat = photo ? wheelMaterial( this.uniforms ) : toonMaterial( { vertexColors: true, rim: 0.25 } );
		// brake-disc heat glow + tyre wear tint (garage inspection)
		const glow = attribute( 'glow', 'float' );
		const heat = this.uniforms.discHeat;
		const isTyre = float( 1 ).sub( step( - 0.5, glow ) );
		const extra = vec3( 1.0, 0.35, 0.05 ).mul( glow.max( 0 ) ).mul( heat ).mul( 2.2 )
			.add( vec3( 0.32, 0.28, 0.36 ).mul( isTyre ).mul( this.uniforms.wear ) ); // worn rubber goes shiny grey
		if ( ! photo ) mat.emissiveNode = mat.emissiveNode ? mat.emissiveNode.add( extra ) : extra;
		mat.userData.keepLit = true; // custom nodes; small on screen, so VR keeps it as is
		this.wheelMaterial = mat;
		const inst = new THREE.InstancedMesh( geo, mat, 4 );
		inst.name = 'wheels';
		inst.frustumCulled = false;
		inst.castShadow = true;
		this.wheels = inst;
		inst.receiveShadow = photo;
		this.root.add( inst );
		if ( photo ) {

			// brake calipers: steer with the hub but don't spin
			const cal = new THREE.BoxGeometry( 0.05, r * 0.34, r * 0.24 );
			cal.translate( - w * 0.1, r * 0.36, - r * 0.22 );
			const calMat = new THREE.MeshPhysicalNodeMaterial( { color: spec.caliperColor ?? 0xb3141c, roughness: 0.35, metalness: 0.2, clearcoat: 0.8 } );
			this.calipers = new THREE.InstancedMesh( cal, calMat, 4 );
			this.calipers.frustumCulled = false;
			this.root.add( this.calipers );

		}
		const fz = this.zOf( spec.frontAxleF ), rz = this.zOf( spec.frontAxleF + spec.wheelbase );
		const tx = spec.track / 2;
		this.wheelPos = [
			new THREE.Vector3( tx, r, fz ), new THREE.Vector3( - tx, r, fz ),
			new THREE.Vector3( tx, r, rz ), new THREE.Vector3( - tx, r, rz )
		];
		this.wheelDrop = [ 0, 0, 0, 0 ];
		this._wq = new THREE.Quaternion();
		this._wm = new THREE.Matrix4();
		this._ws = new THREE.Vector3( 1, 1, 1 );
		this._we = new THREE.Euler( 0, 0, 0, 'YXZ' );
		this.updateWheels( 0 );

	}

	_buildShadow() {

		if ( this.quality.shadows !== 'blob' && this.quality.shadows !== 'headlight' ) return;
		blobTex = blobTex || createBlobShadow();
		const mat = new THREE.MeshBasicNodeMaterial( { map: blobTex, transparent: true, depthWrite: false } );
		mat.fog = true;
		const geo = new THREE.PlaneGeometry( this.spec.width * 1.35, this.spec.length * 1.2 );
		geo.rotateX( - Math.PI / 2 );
		const m = new THREE.Mesh( geo, mat );
		m.position.y = 0.03;
		m.renderOrder = 1;
		m.name = 'blob';
		this.root.add( m );
		this.blob = m;

	}

	// Wheel transforms: suspension drop per wheel, steering on the front axle, spin.
	updateWheels( dt ) {

		const inst = this.wheels;
		for ( let i = 0; i < 4; i ++ ) {

			const p = this.wheelPos[ i ];
			const steer = i < 2 ? this.steer : 0;
			const mirror = p.x < 0 ? Math.PI : 0; // rim face outward on the right side
			this._we.set( mirror ? - this.wheelSpin : this.wheelSpin, steer + mirror, 0, 'YXZ' );
			this._wq.setFromEuler( this._we );
			const pos = new THREE.Vector3( p.x, p.y - this.wheelDrop[ i ], p.z );
			this._wm.compose( pos, this._wq, this._ws );
			inst.setMatrixAt( i, this._wm );
			if ( this.calipers ) {

				this._wq.setFromEuler( this._we.set( 0, steer + mirror, 0, 'YXZ' ) );
				this.calipers.setMatrixAt( i, this._wm.compose( pos, this._wq, this._ws ) );

			}

		}

		inst.instanceMatrix.needsUpdate = true;
		if ( this.calipers ) this.calipers.instanceMatrix.needsUpdate = true;

	}

	setHeadlights( on ) {

		this.popupTarget = on ? 1 : 0;

	}

	update( dt, state ) {

		// pop-up headlight animation: motor-like ease
		const speed = 2.2;
		if ( this.popupAngle !== this.popupTarget ) {

			const d = this.popupTarget - this.popupAngle;
			this.popupAngle += Math.sign( d ) * Math.min( Math.abs( d ), dt * speed );

		}

		const e = this.popupAngle * this.popupAngle * ( 3 - 2 * this.popupAngle );
		if ( this.spec.popup ) {

			this.popups.rotation.x = - this.popupClosed - e * 1.15;
			this.uniforms.head.value = e > 0.7 ? ( e - 0.7 ) / 0.3 * 1.0 : 0;

		} else this.uniforms.head.value = this.popupTarget; // fixed lamps switch instantly
		if ( state ) {

			this.steer = state.steerAngle ?? 0;
			this.wheelSpin = state.wheelSpin ?? 0;
			this.uniforms.brake.value = state.brake > 0.05 ? 1 : 0;
			this.uniforms.reverse.value = state.reversing ? 1 : 0;
			this.uniforms.discHeat.value = state.discHeat ?? 0;

		}

		this.updateWheels( dt );

	}

	// FPP: hide glass (and outline) so the player looks out through the cabin.
	setInterior( on ) {

		this.glass.visible = ! on;
		if ( this.outline ) this.outline.visible = ! on;
		// from the driver's seat the raised pods read as floating boxes over the
		// hood line; the headlight beams still come from the car's spotlights
		this.popups.visible = ! on;
		this.doorMirrors.visible = ! on;

	}

	dispose() {

		this.root.traverse( ( o ) => {

			if ( o.isMesh ) o.geometry.dispose();

		} );
		this.livery?.dispose();

	}

}

// Dark toon glass with a painted sky reflection band and a strong rim.
function makeGlassMaterial() {

	const mat = new THREE.MeshBasicNodeMaterial( { color: 0x1a1830 } );
	const ndv = normalView.dot( positionViewDirection ).saturate();
	const fres = float( 1 ).sub( ndv );
	const band = smoothstep( float( 0.35 ), float( 0.45 ), normalView.y ).mul( smoothstep( float( 0.75 ), float( 0.6 ), normalView.y ) );
	const sky = mix( vec3( 0.1, 0.09, 0.2 ), vec3( 0.55, 0.42, 0.78 ), fres.mul( 0.8 ) );
	mat.colorNode = sky.add( vec3( uRimColor ).mul( band ).mul( 0.35 ) ).add( vec3( 0.9, 0.85, 1.0 ).mul( smoothstep( float( 0.82 ), float( 0.9 ), fres ) ).mul( 0.4 ) );
	return mat;

}

// Emissive lamps. The per-vertex `glow` attribute stores the lamp kind and
// the per-car uniforms decide how bright each kind is right now.
function makeLightMaterial( u ) {

	const mat = new THREE.MeshBasicNodeMaterial( { vertexColors: true } );
	const k = attribute( 'glow', 'float' );
	const isMarker = float( 1 ).sub( step( 0.5, k ) );
	const isTail = step( 0.5, k ).sub( step( 1.5, k ) );
	const isBrake = step( 1.5, k ).sub( step( 2.5, k ) );
	const isRev = step( 2.5, k ).sub( step( 3.5, k ) );
	const isHead = step( 3.5, k );
	const intensity = isMarker.mul( u.marker ).mul( 0.9 )
		.add( isTail.mul( u.tail.add( u.brake.mul( 1.6 ) ) ) )
		.add( isBrake.mul( u.tail.mul( 0.35 ).add( u.brake.mul( 2.6 ) ) ) )
		.add( isRev.mul( u.reverse.mul( 1.8 ).add( 0.12 ) ) )
		.add( isHead.mul( u.head.mul( 2.6 ).add( 0.08 ) ) );
	// colorNode is multiplied by vertex colour afterwards; base 0.15 keeps lenses visible when off
	mat.colorNode = vec4( vec3( intensity.add( 0.15 ) ), 1 );
	mat.fog = false;
	void materialColor; void vertexColor;
	return mat;

}

// Pop-up lamp lens: a rounded-rectangle (squircle) grid in the XZ plane,
// facing -y (the pod's underside), domed outward, with a per-vertex `shade`
// that is hot in the middle and falls off to the rim, rippled by vertical
// prism flutes so the lit lamp has a sealed-beam texture instead of a flat
// disc. dome = 0 gives a flat ring-shaped backing (the chrome reflector).
function popupLensGeometry( w, d, dome = 0.007 ) {

	const NX = 18, NZ = 12, pos = [], glow = [], idx = [];
	for ( let j = 0; j <= NZ; j ++ ) for ( let i = 0; i <= NX; i ++ ) {

		const a = i / NX - 0.5, b = j / NZ - 0.5;
		const cheb = Math.max( Math.abs( a ), Math.abs( b ) ) * 2;
		const sq = Math.pow( Math.pow( Math.abs( a * 2 ), 5 ) + Math.pow( Math.abs( b * 2 ), 5 ), 1 / 5 );
		const k = sq > 1e-6 ? cheb / sq : 1; // square grid -> squircle
		const x = a * k * w, z = b * k * d;
		const r = cheb; // 0 centre .. 1 rim
		pos.push( x, - dome * ( 1 - r * r ), z );
		const flute = 0.86 + 0.14 * Math.cos( a * Math.PI * 2 * 7 );
		glow.push( ( 0.5 + 0.5 * ( 1 - r * r ) ) * flute );

	}

	for ( let j = 0; j < NZ; j ++ ) for ( let i = 0; i < NX; i ++ ) {

		const p0 = j * ( NX + 1 ) + i, p1 = p0 + 1, p2 = p0 + NX + 1, p3 = p2 + 1;
		idx.push( p0, p1, p2, p1, p3, p2 );

	}

	const g = new THREE.BufferGeometry();
	g.setAttribute( 'position', new THREE.Float32BufferAttribute( pos, 3 ) );
	g.setAttribute( 'shade', new THREE.Float32BufferAttribute( glow, 1 ) );
	g.setIndex( idx );
	g.computeVertexNormals();
	// the grid winds toward +y; flip so the lens faces down (-y)
	const n = g.attributes.normal;
	if ( n.getY( Math.floor( n.count / 2 ) ) > 0 ) {

		g.index.array.reverse();
		g.computeVertexNormals();

	}

	return g;

}
