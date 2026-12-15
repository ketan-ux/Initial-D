import * as THREE from 'three/webgpu';
import { smin, smax, sdRoundBox, surfaceNets, clamp, mix } from '../render/sdf.js';

// Organic car body from a signed-distance field.
//
// The loft keys in carSpecs.js become smooth guide curves along the car (f =
// metres from the front bumper). Each cross-section is a lower body with
// tumblehome (bottom half-width w0 → belt half-width w1) smooth-unioned with
// a crowned greenhouse (belt → roof edge w2/yEdge → roof centre yCenter);
// the nose and tail are rounded off, wheel arches carved out with a fillet
// and bumpers blended in. Surface Nets turns it into one seamless mesh.
// Windows are not separate geometry: a per-f table (texture) lets the paint
// shader draw them analytically with crisp edges and a rubber seal.

const TABLE_STEP = 0.01; // m
const _cache = new Map();

function interpKeys( keys, f ) {

	if ( f <= keys[ 0 ][ 0 ] ) return keys[ 0 ].slice( 1 );
	for ( let i = 0; i < keys.length - 1; i ++ ) {

		const a = keys[ i ], b = keys[ i + 1 ];
		if ( f <= b[ 0 ] ) {

			let t = ( f - a[ 0 ] ) / ( b[ 0 ] - a[ 0 ] );
			t = t * t * ( 3 - 2 * t ) * 0.6 + t * 0.4;
			return a.slice( 1 ).map( ( v, k ) => v + ( b[ k + 1 ] - v ) * t );

		}

	}

	return keys[ keys.length - 1 ].slice( 1 );

}

// Section guide table over f ∈ [-pad, L + pad], blurred so key changes flow.
function sectionTable( spec ) {

	const L = spec.length, pad = 0.3;
	const n = Math.ceil( ( L + pad * 2 ) / TABLE_STEP ) + 1;
	const ch = 7;
	let T = new Float32Array( n * ch );
	for ( let i = 0; i < n; i ++ ) {

		const f = - pad + i * TABLE_STEP;
		T.set( interpKeys( spec.loft, clamp( f, 0, L ) ), i * ch );

	}

	// two box blurs ≈ gaussian, σ ≈ 7 cm
	for ( let pass = 0; pass < 2; pass ++ ) {

		const out = new Float32Array( T.length ), R = 9;
		for ( let i = 0; i < n; i ++ ) for ( let c = 0; c < ch; c ++ ) {

			let s = 0, cnt = 0;
			for ( let k = - R; k <= R; k ++ ) {

				const j = clamp( i + k, 0, n - 1 );
				s += T[ j * ch + c ]; cnt ++;

			}

			out[ i * ch + c ] = s / cnt;

		}

		T = out;

	}

	return { T, n, pad, ch };

}

export function buildCarBody( spec, midF, cell = 0.022 ) {

	const key = spec.id + ':' + cell;
	if ( _cache.has( key ) ) return _cache.get( key );
	const L = spec.length;
	const tab = sectionTable( spec );
	const sec = new Float32Array( 7 );
	const at = ( f ) => {

		const x = ( f + tab.pad ) / TABLE_STEP;
		const i = clamp( Math.floor( x ), 0, tab.n - 2 ), t = clamp( x - i, 0, 1 );
		for ( let c = 0; c < 7; c ++ ) sec[ c ] = mix( tab.T[ i * 7 + c ], tab.T[ ( i + 1 ) * 7 + c ], t );
		return sec;

	};

	const axles = [ spec.frontAxleF, spec.frontAxleF + spec.wheelbase ];
	const rA = spec.wheelRadius * 1.14;
	const r = spec.wheelRadius;
	const zOf = ( f ) => midF - f;

	const sdf = ( x, y, z ) => {

		const f = midF - z;
		const [ w0, w1, w2, yb, ybelt, yEdge, yCenter ] = at( f );
		const ax = Math.abs( x );
		// lower body: tumblehome from the sill up to the belt, slight shoulder bulge
		const t = clamp( ( y - yb ) / Math.max( ybelt - yb, 0.05 ), 0, 1 );
		const wl = w0 + ( w1 - w0 ) * ( 1 - ( 1 - t ) * ( 1 - t ) ) + 0.018 * Math.sin( Math.PI * t );
		let lower = smax( ax - wl, yb - y, 0.11 );
		lower = smax( lower, y - ybelt - 0.02, 0.03 );
		// greenhouse / hood / deck: sloped sides to the roof edge, crowned top
		const hU = Math.max( yEdge - ybelt, 0.03 );
		const u = clamp( ( y - ybelt ) / hU, 0, 1 );
		const wu = mix( w1 * 0.985, w2, u );
		const slope = ( w1 * 0.985 - w2 ) / hU;
		const roofY = yCenter - ( yCenter - yEdge ) * Math.pow( Math.min( ax / Math.max( w2, 0.05 ), 1.3 ), 2 );
		let upper = smax( ( ax - wu ) / Math.sqrt( 1 + slope * slope ), y - roofY, 0.075 );
		upper = smax( upper, ybelt - 0.08 - y, 0.02 );
		let d = smin( lower, upper, 0.035 );
		// rounded nose and tail (plan + profile)
		d = smax( d, Math.max( - f, f - L ), 0.17 );
		// bumpers blended into the ends, slightly proud of the body
		d = smin( d, sdRoundBox( x, y - 0.33, z - zOf( 0.06 ), w1 * 0.96, 0.085, 0.09, 0.06 ), 0.04 );
		d = smin( d, sdRoundBox( x, y - 0.38, z - zOf( L - 0.07 ), w1 * 0.97, 0.09, 0.09, 0.06 ), 0.04 );
		// wheel arches: a flared lip around each opening, then a filleted cut
		// into the side wall only
		for ( const fa of axles ) {

			const ra = Math.hypot( y - r, z - zOf( fa ) );
			if ( y > r * 0.2 ) {

				const lip = Math.hypot( ra - ( rA + 0.015 ), ax - ( w1 - 0.025 ) ) - 0.032;
				d = smin( d, lip, 0.05 );

			}

			const well = smax( ra - rA, ( w1 - 0.3 ) - ax, 0.02 );
			d = smax( d, - well, 0.022 );

		}

		return d;

	};

	const bounds = { min: [ - 1.1, 0.08, zOf( L ) - 0.25 ], max: [ 1.1, 1.75, zOf( 0 ) + 0.25 ] };
	const geometry = surfaceNets( sdf, bounds, cell );

	// per-f guide texture for the paint shader: row 0 = belt, roof edge, roof
	// edge half-width; row 1 = glass flags (side, windshield, rear)
	const W = 512;
	const data = new Float32Array( W * 2 * 4 );
	const inR = ( f, rr ) => rr && f >= rr[ 0 ] && f <= rr[ 1 ];
	const g = spec.glass;
	for ( let i = 0; i < W; i ++ ) {

		const f = ( i + 0.5 ) / W * L;
		const s = at( f );
		data.set( [ s[ 4 ], s[ 5 ], s[ 2 ], s[ 6 ] ], i * 4 );
		const pillar = g.pillars.some( ( p ) => inR( f, p ) );
		data.set( [ inR( f, g.side ) && ! pillar ? 1 : 0, inR( f, [ g.windshield[ 0 ] + 0.04, g.windshield[ 1 ] ] ) ? 1 : 0, inR( f, [ g.rear[ 0 ], g.rear[ 1 ] - 0.03 ] ) ? 1 : 0, 0 ], ( W + i ) * 4 );

	}

	const sectionTex = new THREE.DataTexture( data, W, 2, THREE.RGBAFormat, THREE.FloatType );
	sectionTex.magFilter = sectionTex.minFilter = THREE.LinearFilter;
	sectionTex.needsUpdate = true;

	// sphere-traced ray against the body (for seating lamps, trims, mirrors)
	const raycast = ( o, dir, maxT = 3 ) => {

		let t = 0;
		const p = new THREE.Vector3();
		for ( let k = 0; k < 160 && t < maxT; k ++ ) {

			p.copy( o ).addScaledVector( dir, t );
			const d = sdf( p.x, p.y, p.z );
			if ( d < 0.0005 ) {

				const e = 0.002;
				const n = new THREE.Vector3(
					sdf( p.x + e, p.y, p.z ) - sdf( p.x - e, p.y, p.z ),
					sdf( p.x, p.y + e, p.z ) - sdf( p.x, p.y - e, p.z ),
					sdf( p.x, p.y, p.z + e ) - sdf( p.x, p.y, p.z - e ) ).normalize();
				return { point: p.clone(), normal: n };

			}

			t += Math.max( d * 0.8, 0.001 );

		}

		return null;

	};

	const out = { geometry, sdf, sectionTex, raycast, at: ( f ) => Array.from( at( f ) ) };
	_cache.set( key, out );
	return out;

}

// Paint shader for the seamless shell (both art styles). No UVs: the livery
// atlas is projected from the side and top views and blended on the surface
// normal, so there is no seam along the shoulder; windows, their rubber
// seals and black trim bumpers come from analytic masks.
import {
	texture, positionLocal, normalLocal, vec2, vec3, vec4, float, uniform, smoothstep, mix as tmix, max, select, clamp as tclamp
} from 'three/tsl';
import { SIDE_Y0, SIDE_Y1, TOP_V0, TOP_V1 } from './liveries.js';

// posNode / nrmNode: chassis-space position and normal to project with
// (defaults: the mesh's own local frame). The pop-up lids pass their closed-
// pose chassis position so their paint matches the hood around them.
export function shellColorNodes( { livery, sectionTex, spec, midF, posNode = null, nrmNode = null } ) {

	const L = spec.length;
	const uMid = uniform( midF ), uL = uniform( L );
	const p = posNode ?? positionLocal, n = nrmNode ?? normalLocal;
	const f = uMid.sub( p.z );
	const fu = f.div( uL );
	const vLocal = tclamp( p.y.sub( SIDE_Y0 ).div( SIDE_Y1 - SIDE_Y0 ), 0, 1 );
	const uvSide = select( p.x.greaterThanEqual( 0 ), vec2( fu, vLocal.mul( 0.25 ).add( 0.75 ) ), vec2( float( 1 ).sub( fu ), vLocal.mul( 0.25 ).add( 0.5 ) ) );
	const uvTop = vec2( fu, tclamp( p.x.add( 1 ).mul( 0.5 ), 0, 1 ).mul( TOP_V1 - TOP_V0 ).add( TOP_V0 ) );
	const liveryNode = texture( livery );
	const sideCol = liveryNode.sample( uvSide ).rgb;
	const topCol = liveryNode.sample( uvTop ).rgb;
	const paint = tmix( sideCol, topCol, smoothstep( 0.45, 0.65, n.y ) );
	// windows from the guide table
	const s0 = texture( sectionTex, vec2( fu, 0.25 ) ), s1 = texture( sectionTex, vec2( fu, 0.75 ) );
	const ax = p.x.abs(), y = p.y;
	const above = smoothstep( s0.x.add( 0.02 ), s0.x.add( 0.034 ), y );
	const sideGlass = s1.x.mul( above ).mul( smoothstep( s0.y.sub( 0.008 ), s0.y.sub( 0.024 ), y ) ).mul( smoothstep( 0.3, 0.5, n.x.abs() ) );
	const inFrame = smoothstep( s0.z.sub( 0.03 ), s0.z.sub( 0.07 ), ax );
	const wsGlass = s1.y.mul( above ).mul( inFrame ).mul( smoothstep( 0.12, 0.28, n.z ) );
	const rearGlass = s1.z.mul( above ).mul( inFrame ).mul( smoothstep( 0.12, 0.28, n.z.negate() ) );
	const glass = max( max( sideGlass, wsGlass ), rearGlass ).clamp( 0, 1 );
	const seal = glass.mul( float( 1 ).sub( glass ) ).mul( 4 ).clamp( 0, 1 );
	// black trim bumpers (AE86) and the sill line
	const bumper = spec.blackBumpers
		? smoothstep( 0.47, 0.44, y ).mul( max( smoothstep( 0.17, 0.13, f ), smoothstep( L - 0.18, L - 0.14, f ) ) )
		: float( 0 );
	const trim = max( bumper, smoothstep( 0.27, 0.25, y ).mul( 0.85 ) );
	const glassTint = vec3( 0.012, 0.016, 0.02 );
	const rubber = vec3( 0.01, 0.01, 0.012 );
	let color = tmix( paint, vec3( 0.025, 0.025, 0.028 ), trim );
	color = tmix( color, glassTint, glass );
	color = tmix( color, rubber, seal );
	return { color, glass, seal, trim, liveryNode };

}

export function shellMaterial( opts, { photo, toon } ) {

	const nodes = shellColorNodes( opts );
	let mat;
	if ( photo ) {

		mat = new THREE.MeshPhysicalNodeMaterial();
		mat.colorNode = vec4( nodes.color, 1 );
		const rough = tmix( tmix( float( 0.3 ), float( 0.6 ), nodes.trim ), float( 0.02 ), nodes.glass );
		mat.roughnessNode = tmix( rough, float( 0.7 ), nodes.seal );
		mat.metalnessNode = tmix( float( 0.12 ), float( 0 ), max( nodes.glass, nodes.trim ) );
		mat.clearcoatNode = tmix( float( 1 ), float( 0 ), max( nodes.trim, nodes.seal ) );
		mat.clearcoatRoughnessNode = float( 0.03 );

	} else {

		mat = toon( { rim: 0.55 } );
		mat.colorNode = vec4( nodes.color, 1 );

	}

	mat.userData.keepLit = true; // custom nodes: VR lite keeps this one
	mat.userData.liveryNode = nodes.liveryNode;
	return mat;

}
