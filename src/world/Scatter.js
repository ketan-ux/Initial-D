import * as THREE from 'three/webgpu';
import { mulberry32 } from '../core/math.js';
import { rockMaterial, foliageMaterial, grassAtlas, petalSprite } from '../render/photoreal.js';
import { attributeInstancing, instancedGeometry } from '../render/instancing.js';

// Photoreal verge detail along the pass: rocks and gravel spilled at the
// foot of the cuttings and over the shoulder, grass tufts on open ground,
// and a litter of fallen petals. Instanced per ~200 m stretch so each
// stretch is frustum-culled on its own.

function rockGeometry( seed ) {

	const r = mulberry32( seed );
	const g = new THREE.IcosahedronGeometry( 1, 2 );
	const p = g.attributes.position;
	const v = new THREE.Vector3();
	const sq = [ 0.7 + r() * 0.5, 0.45 + r() * 0.3, 0.7 + r() * 0.5 ];
	for ( let i = 0; i < p.count; i ++ ) {

		v.fromBufferAttribute( p, i );
		// lumpy, flat-bottomed boulder with a few facets
		const n = 1 + Math.sin( v.x * 4.1 + seed ) * 0.08 + Math.sin( v.y * 5.3 + v.z * 3.7 ) * 0.07 + ( r() - 0.5 ) * 0.06;
		v.multiplyScalar( n ).multiply( new THREE.Vector3( ...sq ) );
		if ( v.y < - 0.1 ) v.y = - 0.1 + ( v.y + 0.1 ) * 0.25;
		p.setXYZ( i, v.x, v.y, v.z );

	}

	g.computeVertexNormals();
	const col = new Float32Array( p.count * 3 ).fill( 1 );
	g.setAttribute( 'color', new THREE.BufferAttribute( col, 3 ) );
	return g;

}

// Three crossed vertical cards, base at y = 0.
function tuftGeometry() {

	const pos = [], uv = [], nrm = [], sway = [], col = [], idx = [];
	for ( let k = 0; k < 3; k ++ ) {

		const a = ( k / 3 ) * Math.PI;
		const dx = Math.cos( a ) * 0.5, dz = Math.sin( a ) * 0.5;
		const b = pos.length / 3;
		pos.push( - dx, 0, - dz, dx, 0, dz, dx, 1, dz, - dx, 1, - dz );
		uv.push( 0, 0, 1, 0, 1, 1, 0, 1 );
		for ( let i = 0; i < 4; i ++ ) {

			nrm.push( 0, 1, 0 ); col.push( 1, 1, 1 );

		}

		sway.push( 0, 0, 1, 1 );
		idx.push( b, b + 1, b + 2, b, b + 2, b + 3 );

	}

	const g = new THREE.BufferGeometry();
	g.setAttribute( 'position', new THREE.Float32BufferAttribute( pos, 3 ) );
	g.setAttribute( 'uv', new THREE.Float32BufferAttribute( uv, 2 ) );
	g.setAttribute( 'normal', new THREE.Float32BufferAttribute( nrm, 3 ) );
	g.setAttribute( 'color', new THREE.Float32BufferAttribute( col, 3 ) );
	g.setAttribute( 'sway', new THREE.Float32BufferAttribute( sway, 1 ) );
	g.setIndex( idx );
	return g;

}

function petalLitterGeometry() {

	const g = new THREE.PlaneGeometry( 1, 1 ).rotateX( - Math.PI / 2 );
	g.setAttribute( 'color', new THREE.BufferAttribute( new Float32Array( g.attributes.position.count * 3 ).fill( 1 ), 3 ) );
	g.setAttribute( 'sway', new THREE.BufferAttribute( new Float32Array( g.attributes.position.count ), 1 ) );
	return g;

}

export function buildScatter( track, field, sides ) {

	const group = new THREE.Group();
	group.name = 'scatter';
	const rng = mulberry32( 4242 );
	const rocks = [ rockGeometry( 1 ), rockGeometry( 2 ), rockGeometry( 3 ) ];
	const rockMat = attributeInstancing( rockMaterial() );
	const tuft = tuftGeometry();
	const grassMat = attributeInstancing( foliageMaterial( grassAtlas(), { translucency: 0.35, roughness: 0.9 } ) );
	const litter = petalLitterGeometry();
	const litterMat = attributeInstancing( foliageMaterial( petalSprite(), { translucency: 0.5, roughness: 0.6 } ) );
	const W = track.wallOffset;
	const SEG = 100; // samples per stretch (~200 m)
	const m = new THREE.Matrix4(), q = new THREE.Quaternion(), p = new THREE.Vector3(), s = new THREE.Vector3();
	const e = new THREE.Euler();
	for ( let i0 = 0; i0 < track.count; i0 += SEG ) {

		const rockM = [], tuftM = [], litM = [];
		for ( let i = i0; i < Math.min( track.count, i0 + SEG ); i ++ ) {

			for ( const side of [ 1, - 1 ] ) {

				const wall = side > 0 ? sides.wallL[ i ] : sides.wallR[ i ];
				// nothing but petals inside the summit / cooldown lots
				const inLot = ( side > 0 ? track.wallL[ i ] : track.wallR[ i ] ) > W + 0.5;
				const lx = track.lx[ i ] * side, lz = track.lz[ i ] * side;
				const along = ( rng() - 0.5 ) * 2;
				const ax = track.fx[ i ] * along, az = track.fz[ i ] * along;
				// rubble: at the foot of a cutting, or tumbled over the shoulder
				const nRock = inLot ? 0 : wall ? ( rng() < 0.55 ? 1 + Math.floor( rng() * 3 ) : 0 ) : ( rng() < 0.35 ? 1 : 0 );
				for ( let k = 0; k < nRock; k ++ ) {

					const d = wall ? W - 0.15 - rng() * 0.25 : W + 0.4 + rng() * 6;
					const x = track.px[ i ] + lx * d + ax, z = track.pz[ i ] + lz * d + az;
					const y = wall ? track.py[ i ] - 0.05 : field.height( x, z );
					const big = rng() < 0.12;
					const sc = big ? 0.35 + rng() * 0.45 : 0.04 + rng() * 0.16;
					p.set( x, y - sc * 0.15, z );
					q.setFromEuler( e.set( ( rng() - 0.5 ) * 0.4, rng() * 6.28, ( rng() - 0.5 ) * 0.4 ) );
					s.set( sc * ( 0.8 + rng() * 0.5 ), sc, sc * ( 0.8 + rng() * 0.5 ) );
					rockM.push( [ m.compose( p, q, s ).clone(), 0.75 + rng() * 0.4 ] );

				}

				if ( ! wall && ! inLot ) {

					const nTuft = 2 + Math.floor( rng() * 4 );
					for ( let k = 0; k < nTuft; k ++ ) {

						const d = W + 0.3 + Math.pow( rng(), 1.5 ) * 9;
						const x = track.px[ i ] + lx * d + ( rng() - 0.5 ) * 2 * track.fx[ i ], z = track.pz[ i ] + lz * d + ( rng() - 0.5 ) * 2 * track.fz[ i ];
						const y = field.height( x, z );
						const sc = 0.35 + rng() * 0.45;
						p.set( x, y - 0.03, z );
						q.setFromEuler( e.set( 0, rng() * 6.28, 0 ) );
						s.set( sc * 1.4, sc, sc * 1.4 );
						tuftM.push( [ m.compose( p, q, s ).clone(), 0.8 + rng() * 0.35 ] );

					}

				}

				// fallen petals on the verge and in the gutter
				const nLit = 2 + Math.floor( rng() * 5 );
				for ( let k = 0; k < nLit; k ++ ) {

					const d = W - 0.4 + rng() * ( wall ? 0.3 : 4 );
					const x = track.px[ i ] + lx * d + ( rng() - 0.5 ) * 2 * track.fx[ i ], z = track.pz[ i ] + lz * d + ( rng() - 0.5 ) * 2 * track.fz[ i ];
					const y = d < W ? track.py[ i ] - 0.18 : field.height( x, z ) + 0.03;
					p.set( x, y + 0.02, z );
					q.setFromEuler( e.set( ( rng() - 0.5 ) * 0.5, rng() * 6.28, ( rng() - 0.5 ) * 0.5 ) );
					const sc = 0.035 + rng() * 0.025;
					s.set( sc * 0.8, 1, sc );
					litM.push( [ m.compose( p, q, s ).clone(), 0.85 + rng() * 0.2 ] );

				}

			}

		}

		const inst = ( geo, mat, list, shadow ) => {

			if ( ! list.length ) return;
			const im = new THREE.Mesh( instancedGeometry( geo, list.map( ( l ) => l[ 0 ] ), list.map( ( l ) => new THREE.Color( l[ 1 ], l[ 1 ], l[ 1 ] ) ) ), mat );
			im.castShadow = shadow;
			im.receiveShadow = true;
			group.add( im );

		};

		const geoPick = rocks[ ( i0 / SEG ) % rocks.length ];
		inst( geoPick, rockMat, rockM, true );
		inst( tuft, grassMat, tuftM, false );
		inst( litter, litterMat, litM, false );

	}

	return group;

}
