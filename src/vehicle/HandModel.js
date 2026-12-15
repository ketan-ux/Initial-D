import * as THREE from 'three/webgpu';
import { GeoBuilder } from '../render/GeoBuilder.js';

// Anatomical racing glove, modelled in WebXR grip space for a RIGHT hand
// (mirror with scale.x = -1 for the left): the fist wraps a rod along Z with
// the thumb at -Z, the back of the hand faces +X, the wrist sits toward +Y.
//
// Built from: an arched palm (rounded-box mass bent across the knuckles),
// the thenar and hypothenar pads, knuckle bulges, four fingers of three
// tapered phalanges each (bulging slightly at the joints, rounded tips), a
// three-segment thumb, a padded back panel, a suede palm, an elastic cuff
// and a velcro wrist strap with a logo tab. Vertex colours carry the glove's
// panels; UVs tile the leather grain.

const LEATHER = new THREE.Color().setRGB( 0.035, 0.035, 0.04 );
const ACCENT = new THREE.Color().setRGB( 0.55, 0.04, 0.06 );
const SUEDE = new THREE.Color().setRGB( 0.11, 0.11, 0.12 );
const CUFF = new THREE.Color().setRGB( 0.06, 0.06, 0.07 );
const LOGO = new THREE.Color().setRGB( 0.75, 0.75, 0.78 );

const FINGERS = [ // knuckle z, phalanx lengths, base radius
	{ z: - 0.029, len: [ 0.036, 0.025, 0.021 ], r: 0.0094 }, // index
	{ z: - 0.0095, len: [ 0.039, 0.028, 0.022 ], r: 0.0098 }, // middle
	{ z: 0.0095, len: [ 0.036, 0.026, 0.021 ], r: 0.0093 }, // ring
	{ z: 0.027, len: [ 0.029, 0.021, 0.018 ], r: 0.0084 } // pinky
];

// Leather grain is mapped by real size (UV units per metre), so it never
// stretches: planar YZ for the palm masses, circumference x length on tubes.
const GRAIN = 18;
function planarUV( g, ox = 0, oy = 0, oz = 0 ) {

	const p = g.attributes.position, uv = g.attributes.uv;
	for ( let i = 0; i < p.count; i ++ ) uv.setXY( i, ( p.getZ( i ) + oz ) * GRAIN * 0.5, ( p.getY( i ) + oy + p.getX( i ) * 0.5 + ox ) * GRAIN * 0.5 );
	return g;

}

// Rounded-box mass: a sphere pushed toward a box, then scaled.
function roundedMass( hx, hy, hz, power = 0.42, seg = [ 18, 12 ] ) {

	const g = new THREE.SphereGeometry( 1, seg[ 0 ], seg[ 1 ] );
	const p = g.attributes.position;
	for ( let i = 0; i < p.count; i ++ ) {

		const f = ( v ) => Math.sign( v ) * Math.pow( Math.abs( v ), power );
		p.setXYZ( i, f( p.getX( i ) ) * hx, f( p.getY( i ) ) * hy, f( p.getZ( i ) ) * hz );

	}

	g.computeVertexNormals();
	return g;

}

// Tapered tube along a polyline, with a hemispherical cap at the end.
function tubeChain( B, pts, radii, sides = 10, uScale = 0.5 ) {

	const up = new THREE.Vector3( 0, 0, 1 );
	const t = new THREE.Vector3(), n1 = new THREE.Vector3(), n2 = new THREE.Vector3(), d = new THREE.Vector3();
	const rings = [];
	let len = 0;
	for ( let i = 0; i < pts.length; i ++ ) {

		const a = pts[ Math.max( 0, i - 1 ) ], b = pts[ Math.min( pts.length - 1, i + 1 ) ];
		t.subVectors( b, a ).normalize();
		if ( i > 0 ) len += pts[ i ].distanceTo( pts[ i - 1 ] );
		n1.crossVectors( t, Math.abs( t.z ) > 0.9 ? new THREE.Vector3( 0, 1, 0 ) : up ).normalize();
		n2.crossVectors( t, n1 ).normalize();
		const ring = [];
		for ( let k = 0; k <= sides; k ++ ) {

			const ang = ( k / sides ) * Math.PI * 2;
			d.copy( n1 ).multiplyScalar( Math.cos( ang ) ).addScaledVector( n2, Math.sin( ang ) );
			const p = pts[ i ];
			ring.push( B.vertexN( p.x + d.x * radii[ i ], p.y + d.y * radii[ i ], p.z + d.z * radii[ i ], ( k / sides ) * Math.PI * 2 * radii[ 0 ] * GRAIN * uScale, len * GRAIN * 0.5, d.x, d.y, d.z ) );

		}

		rings.push( ring );

	}

	for ( let i = 0; i < rings.length - 1; i ++ ) B.stripRows( rings[ i ], rings[ i + 1 ] );
	// rounded tip
	const last = pts[ pts.length - 1 ], rT = radii[ radii.length - 1 ];
	t.subVectors( last, pts[ pts.length - 2 ] ).normalize();
	n1.crossVectors( t, Math.abs( t.z ) > 0.9 ? new THREE.Vector3( 0, 1, 0 ) : up ).normalize();
	n2.crossVectors( t, n1 ).normalize();
	let prev = rings[ rings.length - 1 ];
	for ( let s = 1; s <= 3; s ++ ) {

		const phi = ( s / 3 ) * Math.PI / 2;
		const ring = [];
		const c = last.clone().addScaledVector( t, Math.sin( phi ) * rT * 0.9 );
		const rr = Math.cos( phi ) * rT;
		for ( let k = 0; k <= sides; k ++ ) {

			const ang = ( k / sides ) * Math.PI * 2;
			d.copy( n1 ).multiplyScalar( Math.cos( ang ) ).addScaledVector( n2, Math.sin( ang ) );
			const nn = d.clone().multiplyScalar( Math.cos( phi ) ).addScaledVector( t, Math.sin( phi ) ).normalize();
			ring.push( B.vertexN( c.x + d.x * rr, c.y + d.y * rr, c.z + d.z * rr, ( k / sides ) * Math.PI * 2 * radii[ 0 ] * GRAIN * uScale, ( len + Math.sin( phi ) * rT ) * GRAIN * 0.5, nn.x, nn.y, nn.z ) );

		}

		B.stripRows( prev, ring );
		prev = ring;

	}

}

// Finger joint chain in the XY plane at depth z (curling toward -X).
function fingerPoints( f, curl ) {

	const pts = [], radii = [];
	const bend = 0.3 + curl * 0.78;
	let a = - 0.26 - bend / 2; // direction (sin a, -cos a)
	const p = new THREE.Vector3( 0.031, - 0.006, f.z );
	pts.push( p.clone() ); radii.push( f.r * 1.05 );
	f.len.forEach( ( L, j ) => {

		const dir = new THREE.Vector3( Math.sin( a ), - Math.cos( a ), 0 );
		// two samples per phalanx: mid (slimmer), end (joint bulge)
		pts.push( p.clone().addScaledVector( dir, L * 0.5 ) ); radii.push( f.r * ( 0.92 - j * 0.08 ) );
		p.addScaledVector( dir, L );
		pts.push( p.clone() ); radii.push( f.r * ( 0.98 - j * 0.1 ) );
		a -= bend;

	} );
	return { pts, radii };

}

const _cache = new Map();

/**
 * Glove geometry for a pose: index = index-finger curl (0 open … 1 fist),
 * rest = middle/ring/pinky curl, thumb = thumb wrap (0 … 1).
 * Results are cached by quantised pose.
 */
export function gloveGeometry( index = 0.8, rest = 0.9, thumb = 0.8 ) {

	const q = ( v ) => Math.round( Math.min( 1, Math.max( 0, v ) ) * 6 );
	const key = `${ q( index ) }:${ q( rest ) }:${ q( thumb ) }`;
	if ( _cache.has( key ) ) return _cache.get( key );
	index = q( index ) / 6; rest = q( rest ) / 6; thumb = q( thumb ) / 6;
	const B = new GeoBuilder( { color: true } );

	// palm mass: back of hand at +X, arched across the knuckles, narrower
	// at the wrist than across the knuckles
	const palm = roundedMass( 0.016, 0.05, 0.044, 0.6, [ 24, 16 ] );
	const pp = palm.attributes.position;
	for ( let i = 0; i < pp.count; i ++ ) {

		const y = pp.getY( i ), z = pp.getZ( i );
		const taper = 1 - Math.max( 0, y / 0.05 ) * 0.22;
		pp.setXYZ( i, pp.getX( i ) - z * z * 6 + ( y < 0 ? y * 0.12 : 0 ), y, z * taper );

	}

	palm.computeVertexNormals();
	planarUV( palm );
	B.setColor( LEATHER );
	B.addGeometry( palm, new THREE.Matrix4().makeTranslation( 0.02, 0.038, 0.0 ), {
		colorFn: ( v, i ) => ( pp.getX( i ) > - 0.002 ? LEATHER : SUEDE )
	} );
	// padded knuckle guard on the back of the hand (the racing-glove look)
	B.setColor( ACCENT );
	const guard = planarUV( roundedMass( 0.006, 0.022, 0.034, 0.5 ) );
	B.addGeometry( guard, new THREE.Matrix4().makeRotationZ( - 0.12 ).setPosition( 0.037, 0.018, 0.0 ) );
	// thenar (thumb base) + hypothenar pads on the palm side
	B.setColor( SUEDE );
	B.addGeometry( planarUV( roundedMass( 0.015, 0.027, 0.018, 0.75 ) ), new THREE.Matrix4().makeTranslation( 0.006, 0.05, - 0.029 ) );
	B.addGeometry( planarUV( roundedMass( 0.011, 0.025, 0.013, 0.75 ) ), new THREE.Matrix4().makeTranslation( 0.008, 0.052, 0.032 ) );
	// knuckle ridges: flattened, half sunk into the back of the hand
	B.setColor( LEATHER );
	for ( const f of FINGERS ) B.addGeometry( planarUV( new THREE.SphereGeometry( f.r, 10, 8 ).scale( 0.7, 0.85, 0.95 ) ), new THREE.Matrix4().makeTranslation( 0.03, - 0.005, f.z ) );

	// fingers
	FINGERS.forEach( ( f, k ) => {

		const { pts, radii } = fingerPoints( f, k === 0 ? index : rest );
		B.setColor( LEATHER );
		tubeChain( B, pts, radii, 10 );

	} );

	// thumb: metacarpal from the thenar pad, over the top of the fist
	const tw = 0.35 + thumb * 0.65;
	const t0 = new THREE.Vector3( 0.008, 0.036, - 0.034 );
	const t1 = new THREE.Vector3( - 0.006, 0.016 - tw * 0.004, - 0.047 );
	const t2 = new THREE.Vector3( - 0.019 - tw * 0.004, 0.002 - tw * 0.012, - 0.05 + tw * 0.002 );
	const t3 = new THREE.Vector3( - 0.024 - tw * 0.008, - 0.012 - tw * 0.016, - 0.043 + tw * 0.006 );
	const t4 = new THREE.Vector3( - 0.025 - tw * 0.01, - 0.024 - tw * 0.018, - 0.036 + tw * 0.008 );
	B.setColor( LEATHER );
	tubeChain( B, [ t0, t0.clone().lerp( t1, 0.5 ), t1, t1.clone().lerp( t2, 0.5 ), t2, t2.clone().lerp( t3, 0.5 ), t3, t4 ], [ 0.015, 0.0135, 0.0118, 0.0108, 0.0112, 0.0098, 0.0095, 0.0085 ], 10 );

	// wrist: elastic cuff, velcro strap wrapping the back, logo tab
	B.setColor( CUFF );
	const cuff = new THREE.CylinderGeometry( 0.031, 0.029, 0.036, 20, 1, true );
	B.addGeometry( cuff, new THREE.Matrix4().makeScale( 0.74, 1, 1.12 ).premultiply( new THREE.Matrix4().makeTranslation( 0.018, 0.1, 0.002 ) ), { uvRemap: ( u, v ) => [ u * 3, v * 0.6 ] } );
	B.setColor( ACCENT );
	B.addGeometry( planarUV( roundedMass( 0.006, 0.011, 0.036, 0.5 ) ), new THREE.Matrix4().makeTranslation( 0.04, 0.091, 0.0 ) );
	B.setColor( LOGO );
	B.addGeometry( planarUV( roundedMass( 0.002, 0.005, 0.011, 0.4 ) ), new THREE.Matrix4().makeTranslation( 0.0465, 0.091, - 0.014 ) );

	const geo = B.build();
	_cache.set( key, geo );
	return geo;

}

// Basis that seats a grip-space glove on a steering-wheel rim (wheel local
// frame: rim in the XY plane, driver on -Z). `angle` is where on the rim the
// hand sits (0 = 3 o'clock, counter-clockwise). Returns { matrix, mirror }.
export function rimGripMatrix( angle, radius ) {

	const R = new THREE.Vector3( Math.cos( angle ), Math.sin( angle ), 0 );
	const T = new THREE.Vector3( - Math.sin( angle ), Math.cos( angle ), 0 ); // counter-clockwise tangent
	const thumbDir = Math.cos( angle ) > 0 ? T.clone() : T.clone().negate(); // thumbs point toward 12 o'clock
	const back = R.clone().multiplyScalar( 0.75 ).add( new THREE.Vector3( 0, 0, - 0.65 ) ).normalize();
	const Z = thumbDir.clone().negate();
	let X = back.clone().addScaledVector( Z, - back.dot( Z ) ).normalize();
	let Y = new THREE.Vector3().crossVectors( Z, X );
	// the wrist (+Y) has to come from the driver's side; otherwise this is a
	// left hand: mirror the glove (its back is then -X)
	const mirror = Y.z > 0;
	if ( mirror ) {

		// mirrored glove: its back is local -X, so the basis X is -back
		X = X.negate();
		Y = new THREE.Vector3().crossVectors( Z, X );

	}

	const m = new THREE.Matrix4().makeBasis( X, Y, Z ).setPosition( R.multiplyScalar( radius ) );
	if ( mirror ) m.multiply( new THREE.Matrix4().makeScale( - 1, 1, 1 ) );
	// where the forearm leaves the glove, for aiming the sleeve
	const wrist = new THREE.Vector3( 0.016, 0.115, 0.002 ).applyMatrix4( m );
	return { matrix: m, mirror, wrist };

}

// Jacket sleeve for a forearm (or upper arm), built along +Y from 0 (wrist /
// elbow) to 1 (elbow / shoulder); the caller scales Y to the real length, so
// radii stay true. Anatomical profile (slim wrist, forearm swelling toward the
// elbow), oval cross-section, fabric folds that bunch at the elbow crease, a
// ribbed knit cuff at the wrist end. Vertex colours: jacket + darker cuff.
const _sleeveCache = new Map();
export function sleeveGeometry( { upper = false } = {} ) {

	const key = upper ? 'upper' : 'fore';
	if ( _sleeveCache.has( key ) ) return _sleeveCache.get( key );
	const RINGS = 44, SEG = 28;
	const pos = [], col = [], uv = [], idx = [];
	const JACKET = new THREE.Color().setRGB( 0.09, 0.1, 0.12 ), KNIT = new THREE.Color().setRGB( 0.035, 0.035, 0.04 );
	const profile = ( t ) => {

		if ( upper ) return 0.047 + Math.sin( t * Math.PI ) * 0.008 + t * 0.006; // biceps, then the shoulder
		// knit cuff (0..0.09), slim wrist, belly of the forearm, elbow
		if ( t < 0.09 ) return 0.036 + Math.sin( t / 0.09 * Math.PI ) * 0.002;
		const u = ( t - 0.09 ) / 0.91;
		return 0.037 + Math.pow( u, 0.8 ) * 0.014 + Math.sin( u * Math.PI ) * 0.004;

	};

	for ( let i = 0; i <= RINGS; i ++ ) {

		const t = i / RINGS;
		const r0 = profile( t );
		const cuff = ! upper && t < 0.09;
		for ( let j = 0; j <= SEG; j ++ ) {

			const th = ( j / SEG ) * Math.PI * 2;
			let r = r0 * ( 1 + 0.12 * Math.cos( 2 * th ) ); // oval: wider than deep
			if ( cuff ) r += 0.0012 * Math.sin( th * 36 ); // knit ribs
			else {

				// folds: long soft ripples, bunching into rings near the elbow
				const bunch = upper ? Math.max( 0, 1 - t * 4 ) : Math.pow( Math.max( 0, ( t - 0.6 ) / 0.4 ), 1.5 );
				r += 0.0032 * Math.sin( th * 3 + t * 17 ) + 0.0022 * Math.sin( th * 5 - t * 29 + 1.3 );
				// diagonal drape creases where the sleeve twists with the wrist
				r -= 0.0026 * Math.pow( Math.max( 0, Math.sin( th * 2 + t * 11 ) ), 6 );
				r += bunch * 0.006 * Math.max( 0, Math.sin( t * 70 + Math.sin( th * 2 ) * 1.5 ) );

			}

			pos.push( Math.cos( th ) * r, t, Math.sin( th ) * r );
			const c = cuff ? KNIT : JACKET;
			col.push( c.r, c.g, c.b );
			uv.push( j / SEG * 8, t * ( upper ? 8 : 10 ) );

		}

	}

	for ( let i = 0; i < RINGS; i ++ ) for ( let j = 0; j < SEG; j ++ ) {

		const a = i * ( SEG + 1 ) + j, b = a + SEG + 1;
		idx.push( a, b, a + 1, b, b + 1, a + 1 );

	}

	const g = new THREE.BufferGeometry();
	g.setAttribute( 'position', new THREE.Float32BufferAttribute( pos, 3 ) );
	g.setAttribute( 'color', new THREE.Float32BufferAttribute( col, 3 ) );
	g.setAttribute( 'uv', new THREE.Float32BufferAttribute( uv, 2 ) );
	g.setIndex( idx );
	// unit-length normals: the normal matrix corrects them for the Y stretch
	g.computeVertexNormals();
	_sleeveCache.set( key, g );
	return g;

}
