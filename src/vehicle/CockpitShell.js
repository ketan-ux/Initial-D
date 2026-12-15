import * as THREE from 'three/webgpu';
import { smin, smax, ssub, sdRoundBox, sdEllipsoid, sdCapsule, sdCylX, sdPoly2, surfaceNets, clamp } from '../render/sdf.js';

// Moulded cabin: the dashboard (cowl, anti-glare top, rolled lip, face,
// gauge binnacle with its dial recess, centre stack flowing into the console
// tunnel, knee bolster, glovebox), the door cards (armrest, map pocket,
// speaker recess), bucket seats (bolsters, integrated headrest) and the
// A/B-pillar + header + headliner frame are each ONE signed-distance field,
// so every part flows into the next like injection-moulded trim.

const _cache = new Map();

const C = ( hex ) => new THREE.Color( hex );

function mirrorX( geo ) {

	const g = geo.clone();
	const p = g.attributes.position, n = g.attributes.normal;
	for ( let i = 0; i < p.count; i ++ ) {

		p.setX( i, - p.getX( i ) ); n.setX( i, - n.getX( i ) );

	}

	const ia = g.index.array;
	for ( let t = 0; t < ia.length; t += 3 ) {

		const tmp = ia[ t + 1 ]; ia[ t + 1 ] = ia[ t + 2 ]; ia[ t + 2 ] = tmp;

	}

	return g;

}

function merge( a, b ) {

	const out = new THREE.BufferGeometry();
	for ( const k of Object.keys( a.attributes ) ) {

		const A = a.attributes[ k ], B = b.attributes[ k ];
		const arr = new Float32Array( A.array.length + B.array.length );
		arr.set( A.array ); arr.set( B.array, A.array.length );
		out.setAttribute( k, new THREE.BufferAttribute( arr, A.itemSize ) );

	}

	const n = a.attributes.position.count;
	const ia = a.index.array, ib = b.index.array;
	const idx = new Uint32Array( ia.length + ib.length );
	idx.set( ia ); for ( let i = 0; i < ib.length; i ++ ) idx[ ia.length + i ] = ib[ i ] + n;
	out.setIndex( new THREE.BufferAttribute( idx, 1 ) );
	out.computeBoundingSphere();
	return out;

}

/**
 * P: { key, e (eye), Z(f), halfW, cowlY, roofY, faceY0, faceY1, dashF0, dashF1,
 *      binF, binTop, stackX, stackF, fEye, wsF, roofF, sW, sR, sideEnd, belt, bPillar }
 * Returns { dash, doors, seats, frame } geometries with vertex colours.
 */
export function buildCockpitShell( P, cell = 0.012 ) {

	if ( _cache.has( P.key + ':' + cell ) ) return _cache.get( P.key + ':' + cell );
	const { e, Z } = P;
	const zD0 = Z( P.dashF0 ), zD1 = Z( P.dashF1 );

	// ---------------------------------------------------------------- dash
	const profile = [
		[ zD0 + 0.06, P.faceY1 - 0.06 ], // firewall, low
		[ zD0 + 0.06, P.cowlY - 0.01 ],
		[ zD0 - 0.02, P.cowlY + 0.004 ], // where the glass meets the dash
		[ zD1 + 0.01, P.faceY0 + 0.012 ], // rolled rear lip
		[ zD1 - 0.025, P.faceY0 - 0.03 ],
		[ zD1 - 0.03, P.faceY1 + 0.05 ], // dash face
		[ zD1 - 0.01, P.faceY1 - 0.02 ]
	];
	const zB = Z( P.binF );
	const pods = [ // vent pockets: [x, y, z(face), half w, half h, round]
		[ - P.halfW + 0.1, P.faceY0 - 0.08, zD1 - 0.028, 0.05, 0.05, true ],
		[ 0.42, P.faceY0 - 0.08, zD1 - 0.028, 0.08, 0.032, false ],
		[ P.halfW - 0.12, P.faceY0 - 0.08, zD1 - 0.028, 0.06, 0.032, false ]
	];
	const zS = Z( P.stackF );
	const stackH = ( P.cowlY - 0.06 - 0.38 ) / 2, stackY = ( P.cowlY - 0.06 + 0.38 ) / 2;
	const consoleLen = ( P.fEye - P.stackF + 0.1 ) / 2, zCon = Z( ( P.stackF + P.fEye + 0.1 ) / 2 );
	const dashSDF = ( x, y, z ) => {

		let d = sdPoly2( z, y, profile ) - 0.018; // rounded profile, extruded across
		d = smax( d, Math.abs( x ) - P.halfW, 0.06 );
		// gauge binnacle: hood + pod flowing into the dash, dial recess carved out
		// shallow visor over the dials; the recess opens fully toward the eye
		const hood = sdEllipsoid( x - e.x, y - ( P.binTop - 0.08 ), z - ( zB - 0.03 ), 0.22, 0.085, 0.09 );
		const pod = sdRoundBox( x - e.x, y - ( ( P.binTop - 0.06 + P.faceY1 ) / 2 ), z - ( zB + 0.03 ), 0.22, ( P.binTop - 0.06 - P.faceY1 ) / 2, 0.05, 0.05 );
		d = smin( d, smin( hood, pod, 0.05 ), 0.07 );
		d = ssub( d, sdRoundBox( x - e.x, y - ( P.binTop - 0.09 ), z - ( zB - 0.04 ), 0.186, 0.066, 0.15, 0.035 ), 0.012 );
		// knee bolster + glovebox
		d = smin( d, sdRoundBox( x - e.x, y - ( P.faceY1 + 0.02 ), z - ( zD1 - 0.1 ), 0.3, 0.075, 0.055, 0.05 ), 0.06 );
		d = smin( d, sdRoundBox( x - 0.5, y - ( P.faceY1 + 0.13 ), z - ( zD1 - 0.035 ), 0.24, 0.08, 0.02, 0.02 ), 0.03 );
		// centre stack and console tunnel
		d = smin( d, sdRoundBox( x - P.stackX, y - stackY, z - zS, 0.17, stackH, 0.045, 0.035 ), 0.08 );
		d = smin( d, sdRoundBox( x - P.stackX, y - 0.42, z - zCon, 0.13, 0.11, consoleLen, 0.05 ), 0.08 );
		d = smin( d, sdRoundBox( x - P.stackX, y - 0.54, z - Z( P.fEye - 0.05 ), 0.1, 0.03, 0.2, 0.028 ), 0.04 ); // armrest lid
		// vent pockets (dash face + stack face)
		for ( const [ vx, vy, vz, hw, hh, round ] of pods ) {

			const pocket = round ? Math.max( Math.hypot( x - vx, y - vy ) - hw, Math.abs( z - vz ) - 0.03 ) : sdRoundBox( x - vx, y - vy, z - vz, hw, hh, 0.03, 0.012 );
			d = ssub( d, pocket, 0.008 );

		}

		for ( const s of [ - 1, 1 ] ) d = ssub( d, sdRoundBox( x - ( P.stackX + s * 0.08 ), y - ( P.faceY0 - 0.05 ), z - ( zS - 0.045 ), 0.068, 0.034, 0.025, 0.012 ), 0.008 );
		return d;

	};

	const dashBounds = { min: [ - P.halfW - 0.05, 0.24, Z( P.fEye + 0.2 ) ], max: [ P.halfW + 0.05, P.binTop + 0.08, zD0 + 0.12 ] };
	const INTERIOR = C( 0x34323c ), TOPC = C( 0x24222a ), CONSOLE = C( 0x1f1d24 );
	const dash = surfaceNets( dashSDF, dashBounds, cell, {
		color: true,
		attrs: ( p, n ) => ( { color: ( n.y > 0.55 && p.y > P.faceY0 - 0.02 ? TOPC : p.y < 0.6 && Math.abs( p.x - P.stackX ) < 0.2 ? CONSOLE : INTERIOR ).toArray() } )
	} );

	// ---------------------------------------------------------------- doors
	const f0 = P.wsF + 0.12, f1 = P.sideEnd - 0.1;
	const zDoor = Z( ( f0 + f1 ) / 2 ), doorHalf = ( f1 - f0 ) / 2;
	const xD = P.halfW + 0.03;
	const doorSDF = ( x, y, z ) => {

		let d = sdRoundBox( x - xD, y - ( P.belt + 0.3 ) / 2, z - zDoor, 0.022, ( P.belt - 0.3 ) / 2, doorHalf, 0.02 );
		d = smin( d, sdCapsule( x, y, z, xD - 0.012, P.belt + 0.004, Z( f0 + 0.03 ), xD - 0.012, P.belt + 0.004, Z( f1 - 0.03 ), 0.03 ), 0.03 ); // padded sill
		d = smin( d, sdRoundBox( x - ( xD - 0.05 ), y - ( P.belt - 0.13 ), z - Z( P.fEye - 0.12 ), 0.04, 0.025, 0.2, 0.024 ), 0.05 ); // armrest
		d = smin( d, sdRoundBox( x - ( xD - 0.025 ), y - 0.42, z - Z( P.fEye - 0.35 ), 0.018, 0.09, 0.26, 0.016 ), 0.035 ); // map pocket
		d = ssub( d, sdCylX( x - ( xD - 0.02 ), y - 0.47, z - Z( P.wsF + 0.35 ), 0.065, 0.025 ), 0.01 ); // speaker recess
		return d;

	};

	const half = surfaceNets( doorSDF, { min: [ xD - 0.12, 0.22, Z( f1 ) - 0.06 ], max: [ xD + 0.06, P.belt + 0.06, Z( f0 ) + 0.06 ] }, cell * 1.2, {
		color: true, attrs: ( p ) => ( { color: ( p.y > P.belt - 0.03 ? TOPC : INTERIOR ).toArray() } )
	} );
	const doors = merge( half, mirrorX( half ) );

	// ---------------------------------------------------------------- seats
	const sx = Math.abs( e.x ), sz = e.z;
	const tilt = - 0.18, ct = Math.cos( tilt ), st = Math.sin( tilt );
	const seatSDF = ( x, y, z ) => {

		const lx = x - sx;
		let d = sdRoundBox( lx, y - 0.36, z - ( sz + 0.05 ), 0.23, 0.05, 0.25, 0.05 ); // cushion
		// backrest in its own reclined frame
		const by = y - 0.74, bz = z - ( sz - 0.3 );
		const ry = by * ct - bz * st, rz = by * st + bz * ct;
		d = smin( d, sdRoundBox( lx, ry, rz, 0.21, 0.36, 0.05, 0.05 ), 0.08 );
		d = smin( d, sdRoundBox( lx, ry - 0.36, rz + 0.01, 0.13, 0.09, 0.05, 0.05 ), 0.06 ); // headrest
		for ( const s of [ - 1, 1 ] ) {

			d = smin( d, sdCapsule( lx, y, z, s * 0.21, 0.46, sz - 0.24, s * 0.22, 0.98, sz - 0.34, 0.058 ), 0.05 ); // back bolsters
			d = smin( d, sdCapsule( lx, y, z, s * 0.2, 0.42, sz + 0.26, s * 0.2, 0.43, sz - 0.18, 0.05 ), 0.05 ); // cushion bolsters

		}

		return d;

	};

	const FABRIC = C( 0x232129 ), BOLSTER = C( 0x8a2236 );
	const seatHalf = surfaceNets( seatSDF, { min: [ sx - 0.34, 0.24, sz - 0.55 ], max: [ sx + 0.34, 1.2, sz + 0.38 ] }, cell * 1.3, {
		color: true, attrs: ( p ) => ( { color: ( Math.abs( p.x - sx ) > 0.165 && p.y > 0.4 ? BOLSTER : FABRIC ).toArray() } )
	} );
	const seats = merge( seatHalf, mirrorX( seatHalf ) );

	// ---------------------------------------------------------------- frame
	const roofLen = P.sideEnd - P.roofF + 0.2;
	const zHead = Z( P.roofF + 0.02 );
	const frameSDF = ( x, y, z ) => {

		const ax = Math.abs( x );
		let d = sdRoundBox( x, y - P.roofY, z - Z( P.roofF + roofLen / 2 - 0.1 ), P.sR.w2 - 0.02, 0.014, roofLen / 2, 0.012 ); // headliner
		d = smin( d, sdCapsule( x, y, z, - P.sR.w2 + 0.06, P.roofY - 0.025, zHead, P.sR.w2 - 0.06, P.roofY - 0.025, zHead, 0.038 ), 0.04 ); // header rail
		d = smin( d, sdCapsule( ax, y, z, P.sW.w2 - 0.05, P.cowlY, Z( P.wsF ), P.sR.w2 - 0.07, P.roofY - 0.02, Z( P.roofF ), 0.048 ), 0.05 ); // A-pillars
		if ( P.bPillar ) {

			const zb = Z( P.bPillar.f );
			d = smin( d, sdCapsule( ax, y, z, P.bPillar.w2 + 0.015, P.bPillar.belt, zb, P.sR.w2 - 0.04, P.roofY - 0.01, zb, 0.05 ), 0.05 );

		}

		return d;

	};

	const frame = surfaceNets( frameSDF, { min: [ - P.sR.w2 - 0.12, P.cowlY - 0.06, Z( P.sideEnd + 0.15 ) ], max: [ P.sR.w2 + 0.12, P.roofY + 0.06, Z( P.wsF ) + 0.08 ] }, cell * 1.3, {
		color: true, attrs: ( p ) => ( { color: ( p.y > P.roofY - 0.015 ? C( 0x4a4752 ) : C( 0x3d3a45 ) ).toArray() } )
	} );

	const out = { dash, doors, seats, frame };
	_cache.set( P.key + ':' + cell, out );
	return out;

}
