import * as THREE from 'three/webgpu';

// Signed-distance modelling: shapes are fields d(x,y,z) (< 0 inside),
// combined with smooth unions / subtractions so parts flow into each other
// with fillets instead of seams, then turned into a mesh with Surface Nets
// (one vertex per boundary cell, refined onto the surface, normals from the
// field gradient → smooth, organic, crease-free surfaces).

export const clamp = ( v, a, b ) => ( v < a ? a : v > b ? b : v );
export const mix = ( a, b, t ) => a + ( b - a ) * t;

// polynomial smooth min / max (k = blend radius in metres)
export function smin( a, b, k ) {

	if ( k <= 0 ) return Math.min( a, b );
	const h = Math.max( k - Math.abs( a - b ), 0 ) / k;
	return Math.min( a, b ) - h * h * k * 0.25;

}

export function smax( a, b, k ) {

	return - smin( - a, - b, k );

}

// smooth subtraction: a minus b
export const ssub = ( a, b, k ) => smax( a, - b, k );

export function sdRoundBox( px, py, pz, bx, by, bz, r ) {

	const qx = Math.abs( px ) - bx + r, qy = Math.abs( py ) - by + r, qz = Math.abs( pz ) - bz + r;
	const ox = Math.max( qx, 0 ), oy = Math.max( qy, 0 ), oz = Math.max( qz, 0 );
	return Math.hypot( ox, oy, oz ) + Math.min( Math.max( qx, qy, qz ), 0 ) - r;

}

export function sdEllipsoid( px, py, pz, rx, ry, rz ) {

	const k0 = Math.hypot( px / rx, py / ry, pz / rz );
	const k1 = Math.hypot( px / ( rx * rx ), py / ( ry * ry ), pz / ( rz * rz ) );
	return k1 > 1e-9 ? k0 * ( k0 - 1 ) / k1 : - Math.min( rx, ry, rz );

}

export function sdCapsule( px, py, pz, ax, ay, az, bx, by, bz, r ) {

	const pax = px - ax, pay = py - ay, paz = pz - az, bax = bx - ax, bay = by - ay, baz = bz - az;
	const h = clamp( ( pax * bax + pay * bay + paz * baz ) / ( bax * bax + bay * bay + baz * baz ), 0, 1 );
	return Math.hypot( pax - bax * h, pay - bay * h, paz - baz * h ) - r;

}

// capped cylinder along X (wheel arches, vents)
export function sdCylX( px, py, pz, r, h ) {

	const dx = Math.abs( px ) - h, dr = Math.hypot( py, pz ) - r;
	return Math.min( Math.max( dx, dr ), 0 ) + Math.hypot( Math.max( dx, 0 ), Math.max( dr, 0 ) );

}

// 2D rounded rectangle (centred), for section profiles
export function sdRoundRect2( px, py, bx, by, r ) {

	const qx = Math.abs( px ) - bx + r, qy = Math.abs( py ) - by + r;
	return Math.hypot( Math.max( qx, 0 ), Math.max( qy, 0 ) ) + Math.min( Math.max( qx, qy ), 0 ) - r;

}

/**
 * Surface Nets polygoniser.
 * sdf(x, y, z) → distance; bounds {min:[x,y,z], max:[x,y,z]}; cell size (m).
 * Returns a BufferGeometry with position + normal (from the gradient).
 * opts.attrs(p: Vector3, n: Vector3) → { uv: [u,v], color: [r,g,b] } optional.
 */
export function surfaceNets( sdf, bounds, cell, opts = {} ) {

	const [ x0, y0, z0 ] = bounds.min, [ x1, y1, z1 ] = bounds.max;
	const nx = Math.ceil( ( x1 - x0 ) / cell ) + 1, ny = Math.ceil( ( y1 - y0 ) / cell ) + 1, nz = Math.ceil( ( z1 - z0 ) / cell ) + 1;
	const field = new Float32Array( nx * ny * nz );
	const idx = ( i, j, k ) => ( k * ny + j ) * nx + i;
	for ( let k = 0; k < nz; k ++ ) for ( let j = 0; j < ny; j ++ ) for ( let i = 0; i < nx; i ++ ) {

		field[ idx( i, j, k ) ] = sdf( x0 + i * cell, y0 + j * cell, z0 + k * cell );

	}

	// one vertex per cell that straddles the surface
	const cellVert = new Int32Array( ( nx - 1 ) * ( ny - 1 ) * ( nz - 1 ) ).fill( - 1 );
	const cidx = ( i, j, k ) => ( k * ( ny - 1 ) + j ) * ( nx - 1 ) + i;
	const pos = [];
	const corners = [ [ 0, 0, 0 ], [ 1, 0, 0 ], [ 0, 1, 0 ], [ 1, 1, 0 ], [ 0, 0, 1 ], [ 1, 0, 1 ], [ 0, 1, 1 ], [ 1, 1, 1 ] ];
	const edges = [ [ 0, 1 ], [ 2, 3 ], [ 4, 5 ], [ 6, 7 ], [ 0, 2 ], [ 1, 3 ], [ 4, 6 ], [ 5, 7 ], [ 0, 4 ], [ 1, 5 ], [ 2, 6 ], [ 3, 7 ] ];
	const v = new Float32Array( 8 );
	for ( let k = 0; k < nz - 1; k ++ ) for ( let j = 0; j < ny - 1; j ++ ) for ( let i = 0; i < nx - 1; i ++ ) {

		let mask = 0;
		for ( let c = 0; c < 8; c ++ ) {

			const [ a, b, d ] = corners[ c ];
			v[ c ] = field[ idx( i + a, j + b, k + d ) ];
			if ( v[ c ] < 0 ) mask |= 1 << c;

		}

		if ( mask === 0 || mask === 255 ) continue;
		let sx = 0, sy = 0, sz = 0, n = 0;
		for ( const [ ea, eb ] of edges ) {

			const va = v[ ea ], vb = v[ eb ];
			if ( ( va < 0 ) === ( vb < 0 ) ) continue;
			const t = va / ( va - vb );
			const A = corners[ ea ], B = corners[ eb ];
			sx += A[ 0 ] + ( B[ 0 ] - A[ 0 ] ) * t; sy += A[ 1 ] + ( B[ 1 ] - A[ 1 ] ) * t; sz += A[ 2 ] + ( B[ 2 ] - A[ 2 ] ) * t;
			n ++;

		}

		cellVert[ cidx( i, j, k ) ] = pos.length / 3;
		pos.push( x0 + ( i + sx / n ) * cell, y0 + ( j + sy / n ) * cell, z0 + ( k + sz / n ) * cell );

	}

	// quads across every grid edge with a sign change
	const index = [];
	for ( let k = 1; k < nz - 1; k ++ ) for ( let j = 1; j < ny - 1; j ++ ) for ( let i = 1; i < nx - 1; i ++ ) {

		const inside = field[ idx( i, j, k ) ] < 0;
		// +x edge: cells (i, j-1..j, k-1..k)
		if ( inside !== ( field[ idx( i + 1, j, k ) ] < 0 ) ) {

			const a = cellVert[ cidx( i, j - 1, k - 1 ) ], b = cellVert[ cidx( i, j, k - 1 ) ], c = cellVert[ cidx( i, j, k ) ], d = cellVert[ cidx( i, j - 1, k ) ];
			if ( a >= 0 && b >= 0 && c >= 0 && d >= 0 ) inside ? index.push( a, b, c, a, c, d ) : index.push( a, c, b, a, d, c );

		}

		if ( inside !== ( field[ idx( i, j + 1, k ) ] < 0 ) ) {

			const a = cellVert[ cidx( i - 1, j, k - 1 ) ], b = cellVert[ cidx( i, j, k - 1 ) ], c = cellVert[ cidx( i, j, k ) ], d = cellVert[ cidx( i - 1, j, k ) ];
			if ( a >= 0 && b >= 0 && c >= 0 && d >= 0 ) inside ? index.push( a, c, b, a, d, c ) : index.push( a, b, c, a, c, d );

		}

		if ( inside !== ( field[ idx( i, j, k + 1 ) ] < 0 ) ) {

			const a = cellVert[ cidx( i - 1, j - 1, k ) ], b = cellVert[ cidx( i, j - 1, k ) ], c = cellVert[ cidx( i, j, k ) ], d = cellVert[ cidx( i - 1, j, k ) ];
			if ( a >= 0 && b >= 0 && c >= 0 && d >= 0 ) inside ? index.push( a, b, c, a, c, d ) : index.push( a, c, b, a, d, c );

		}

	}

	// refine vertices onto the surface and take normals from the gradient
	const P = new Float32Array( pos ), N = new Float32Array( pos.length );
	const e = cell * 0.25;
	for ( let q = 0; q < P.length; q += 3 ) {

		let px = P[ q ], py = P[ q + 1 ], pz = P[ q + 2 ];
		for ( let it = 0; it < 2; it ++ ) {

			const d = sdf( px, py, pz );
			let gx = sdf( px + e, py, pz ) - sdf( px - e, py, pz ), gy = sdf( px, py + e, pz ) - sdf( px, py - e, pz ), gz = sdf( px, py, pz + e ) - sdf( px, py, pz - e );
			const gl = Math.hypot( gx, gy, gz ) || 1;
			gx /= gl; gy /= gl; gz /= gl;
			const step = clamp( d, - cell * 0.5, cell * 0.5 );
			px -= gx * step; py -= gy * step; pz -= gz * step;
			if ( it === 1 ) {

				N[ q ] = gx; N[ q + 1 ] = gy; N[ q + 2 ] = gz;

			}

		}

		P[ q ] = px; P[ q + 1 ] = py; P[ q + 2 ] = pz;

	}

	const g = new THREE.BufferGeometry();
	g.setAttribute( 'position', new THREE.BufferAttribute( P, 3 ) );
	g.setAttribute( 'normal', new THREE.BufferAttribute( N, 3 ) );
	const count = P.length / 3;
	if ( opts.attrs ) {

		const uv = new Float32Array( count * 2 ), col = opts.color ? new Float32Array( count * 3 ) : null;
		const p = new THREE.Vector3(), n = new THREE.Vector3();
		for ( let i = 0; i < count; i ++ ) {

			p.fromArray( P, i * 3 ); n.fromArray( N, i * 3 );
			const a = opts.attrs( p, n );
			if ( a.uv ) {

				uv[ i * 2 ] = a.uv[ 0 ]; uv[ i * 2 + 1 ] = a.uv[ 1 ];

			}

			if ( col && a.color ) col.set( a.color, i * 3 );

		}

		g.setAttribute( 'uv', new THREE.BufferAttribute( uv, 2 ) );
		if ( col ) g.setAttribute( 'color', new THREE.BufferAttribute( col, 3 ) );

	}

	g.setIndex( count > 65535 ? new THREE.Uint32BufferAttribute( index, 1 ) : new THREE.Uint16BufferAttribute( index, 1 ) );
	g.computeBoundingSphere();
	g.computeBoundingBox();
	return g;

}

// Split one geometry into several index groups by a per-triangle classifier
// (shared vertex buffers). Returns an array of geometries.
export function splitByTriangle( geo, classify, groups ) {

	const pos = geo.attributes.position, ia = geo.index.array;
	const lists = Array.from( { length: groups }, () => [] );
	const c = new THREE.Vector3(), a = new THREE.Vector3(), b = new THREE.Vector3(), d = new THREE.Vector3();
	for ( let t = 0; t < ia.length; t += 3 ) {

		a.fromBufferAttribute( pos, ia[ t ] ); b.fromBufferAttribute( pos, ia[ t + 1 ] ); d.fromBufferAttribute( pos, ia[ t + 2 ] );
		c.copy( a ).add( b ).add( d ).multiplyScalar( 1 / 3 );
		lists[ classify( c, ia[ t ] ) ].push( ia[ t ], ia[ t + 1 ], ia[ t + 2 ] );

	}

	return lists.map( ( l ) => {

		const g = new THREE.BufferGeometry();
		for ( const k in geo.attributes ) g.setAttribute( k, geo.attributes[ k ] );
		g.setIndex( pos.count > 65535 ? new THREE.Uint32BufferAttribute( l, 1 ) : new THREE.Uint16BufferAttribute( l, 1 ) );
		g.computeBoundingSphere();
		return g;

	} );

}

// exact 2D distance to a closed polygon [[x,y], …] (negative inside)
export function sdPoly2( px, py, V ) {

	let d = ( px - V[ 0 ][ 0 ] ) ** 2 + ( py - V[ 0 ][ 1 ] ) ** 2, s = 1;
	for ( let i = 0, j = V.length - 1; i < V.length; j = i, i ++ ) {

		const ex = V[ j ][ 0 ] - V[ i ][ 0 ], ey = V[ j ][ 1 ] - V[ i ][ 1 ];
		const wx = px - V[ i ][ 0 ], wy = py - V[ i ][ 1 ];
		const h = clamp( ( wx * ex + wy * ey ) / ( ex * ex + ey * ey ), 0, 1 );
		const bx = wx - ex * h, by = wy - ey * h;
		d = Math.min( d, bx * bx + by * by );
		const c1 = py >= V[ i ][ 1 ], c2 = py < V[ j ][ 1 ], c3 = ex * wy > ey * wx;
		if ( ( c1 && c2 && c3 ) || ( ! c1 && ! c2 && ! c3 ) ) s = - s;

	}

	return s * Math.sqrt( d );

}
