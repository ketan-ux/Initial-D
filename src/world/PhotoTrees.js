import * as THREE from 'three/webgpu';
import { GeoBuilder } from '../render/GeoBuilder.js';
import { mulberry32 } from '../core/math.js';

// Photoreal tree templates. Each template is a pair of merged geometries:
//   bark  — trunk + limbs as tapered tubes (bark texture, tiled along length)
//   cards — alpha-tested foliage cards (blossom clusters / cedar needle sprays)
// with per-vertex colour and a `sway` weight for the wind shader. Cards get
// "canopy normals" (pointing out from the crown) so the crown shades as a
// soft volume instead of a pile of flat quads.

const _up = new THREE.Vector3( 0, 1, 0 );

function tube( B, pts, radii, sides, swayAt ) {

	const rings = [];
	let len = 0;
	const t = new THREE.Vector3(), n1 = new THREE.Vector3(), n2 = new THREE.Vector3(), d = new THREE.Vector3();
	for ( let i = 0; i < pts.length; i ++ ) {

		const p = pts[ i ];
		if ( i > 0 ) len += p.distanceTo( pts[ i - 1 ] );
		const a = pts[ Math.max( 0, i - 1 ) ], b = pts[ Math.min( pts.length - 1, i + 1 ) ];
		t.subVectors( b, a ).normalize();
		n1.crossVectors( t, Math.abs( t.y ) > 0.9 ? new THREE.Vector3( 1, 0, 0 ) : _up ).normalize();
		n2.crossVectors( t, n1 ).normalize();
		const ring = [];
		for ( let k = 0; k <= sides; k ++ ) {

			const ang = ( k / sides ) * Math.PI * 2;
			d.copy( n1 ).multiplyScalar( Math.cos( ang ) ).addScaledVector( n2, Math.sin( ang ) );
			B.setSway( swayAt( p ) );
			ring.push( B.vertexN( p.x + d.x * radii[ i ], p.y + d.y * radii[ i ], p.z + d.z * radii[ i ], ( k / sides ) * 2, len * 0.6, d.x, d.y, d.z ) );

		}

		rings.push( ring );

	}

	for ( let i = 0; i < rings.length - 1; i ++ ) B.stripRows( rings[ i ], rings[ i + 1 ] );

}

// A quad card. corners a,b (base pair) and c,d (tip pair), uv rect, shading normal.
function card( B, a, b, c, d, uvRect, n, sway ) {

	const [ u0, v0, u1, v1 ] = uvRect;
	B.setSway( sway );
	const i0 = B.vertexN( a.x, a.y, a.z, u0, v1, n.x, n.y, n.z );
	const i1 = B.vertexN( b.x, b.y, b.z, u1, v1, n.x, n.y, n.z );
	const i2 = B.vertexN( c.x, c.y, c.z, u1, v0, n.x, n.y, n.z );
	const i3 = B.vertexN( d.x, d.y, d.z, u0, v0, n.x, n.y, n.z );
	B.quad( i0, i1, i2, i3 );

}

function sakura( seed, hi ) {

	const r = mulberry32( seed );
	const bark = new GeoBuilder( { color: true, sway: true } );
	const cards = new GeoBuilder( { color: true, sway: true } );
	const sides = hi ? 9 : 5;
	const swayAt = ( p ) => Math.max( 0, ( p.y - 2.2 ) / 5 ) * 0.35;
	const lean = new THREE.Vector3( ( r() - 0.5 ) * 0.7, 0, ( r() - 0.5 ) * 0.7 );
	const forkY = 2.2 + r() * 0.6;
	const fork = new THREE.Vector3( lean.x, forkY, lean.z );
	bark.setColor( new THREE.Color().setRGB( 0.72, 0.66, 0.64 ) );
	tube( bark, [ new THREE.Vector3( 0, - 0.4, 0 ), new THREE.Vector3( 0, 0.15, 0 ), new THREE.Vector3( lean.x * 0.4, forkY * 0.5, lean.z * 0.4 ), fork ], [ 0.5, 0.34, 0.27, 0.22 ], sides, swayAt );
	const anchors = [];
	const nMain = 4 + Math.floor( r() * 2 );
	for ( let i = 0; i < nMain; i ++ ) {

		const az = ( i / nMain ) * Math.PI * 2 + r() * 0.7;
		const el = 0.45 + r() * 0.5;
		const len = 2.6 + r() * 1.3;
		const dir = new THREE.Vector3( Math.cos( az ) * Math.cos( el ), Math.sin( el ), Math.sin( az ) * Math.cos( el ) );
		const mid = fork.clone().addScaledVector( dir, len * 0.5 ).add( new THREE.Vector3( 0, 0.3, 0 ) );
		const end = fork.clone().addScaledVector( dir, len ).add( new THREE.Vector3( 0, 0.15 + r() * 0.5, 0 ) );
		tube( bark, [ fork, mid, end ], [ 0.16, 0.1, 0.035 ], hi ? 7 : 4, swayAt );
		anchors.push( mid, end, mid.clone().lerp( end, 0.5 ) );
		const nSub = hi ? 3 : 1;
		for ( let k = 0; k < nSub; k ++ ) {

			const a2 = az + ( r() - 0.5 ) * 1.6, e2 = el + 0.1 + r() * 0.35, l2 = 1.1 + r() * 0.9;
			const d2 = new THREE.Vector3( Math.cos( a2 ) * Math.cos( e2 ), Math.sin( e2 ), Math.sin( a2 ) * Math.cos( e2 ) );
			const from = mid.clone().lerp( end, r() * 0.6 );
			const to = from.clone().addScaledVector( d2, l2 );
			if ( hi ) tube( bark, [ from, to ], [ 0.05, 0.015 ], 4, swayAt );
			anchors.push( to, from.clone().lerp( to, 0.6 ) );

		}

	}

	// blossom crown: clusters on the limb ends and twigs, plus a filled
	// interior (points pulled toward the crown centre) so a tree in full
	// bloom reads as a dense cloud rather than a ring of sprigs
	const crown = fork.clone().add( new THREE.Vector3( 0, 1.7, 0 ) );
	for ( let k = 0, n0 = anchors.length; k < n0; k ++ ) anchors.push( anchors[ k ].clone().lerp( crown, 0.35 + r() * 0.3 ) );
	const nCards = hi ? 125 : 44;
	const size = hi ? 1.65 : 2.5;
	const a = new THREE.Vector3(), b2 = new THREE.Vector3(), c = new THREE.Vector3(), d = new THREE.Vector3();
	for ( let k = 0; k < nCards; k ++ ) {

		const p = anchors[ Math.floor( r() * anchors.length ) ].clone().add( new THREE.Vector3( ( r() - 0.5 ) * 0.9, ( r() - 0.3 ) * 0.7, ( r() - 0.5 ) * 0.9 ) );
		const s = size * ( 0.75 + r() * 0.5 );
		const nrm = new THREE.Vector3( r() - 0.5, r() * 0.8, r() - 0.5 ).normalize();
		const t1 = new THREE.Vector3().crossVectors( nrm, Math.abs( nrm.y ) > 0.95 ? new THREE.Vector3( 1, 0, 0 ) : _up ).normalize();
		const t2 = new THREE.Vector3().crossVectors( nrm, t1 ).normalize();
		const rot = r() * Math.PI * 2;
		const e1 = t1.clone().multiplyScalar( Math.cos( rot ) ).addScaledVector( t2, Math.sin( rot ) ).multiplyScalar( s / 2 );
		const e2 = t2.clone().multiplyScalar( Math.cos( rot ) ).addScaledVector( t1, - Math.sin( rot ) ).multiplyScalar( s / 2 );
		a.copy( p ).sub( e1 ).sub( e2 ); b2.copy( p ).add( e1 ).sub( e2 );
		c.copy( p ).add( e1 ).add( e2 ); d.copy( p ).sub( e1 ).add( e2 );
		const q = Math.floor( r() * 4 );
		const u0 = ( q % 2 ) * 0.5, v0 = q < 2 ? 0.5 : 0;
		const out = p.clone().sub( crown ).normalize();
		const n = out.multiplyScalar( 0.75 ).addScaledVector( nrm, 0.2 ).add( new THREE.Vector3( 0, 0.35, 0 ) ).normalize();
		const tone = 0.9 + r() * 0.2;
		cards.setColor( new THREE.Color().setRGB( tone, tone * ( 0.97 + r() * 0.05 ), tone ) );
		card( cards, a, b2, c, d, [ u0, v0, u0 + 0.5, v0 + 0.5 ], n, 0.6 + Math.max( 0, p.y - 3 ) * 0.1 );

	}

	return { bark: bark.build(), cards: cards.build() };

}

function cedar( seed, hi ) {

	// Sugi: a straight reddish trunk, bare below, then a dense narrow cone of
	// drooping spray tiers all the way up, the leader hidden in an upturned
	// tuft of sprays at the very top.
	const r = mulberry32( seed );
	const bark = new GeoBuilder( { color: true, sway: true } );
	const cards = new GeoBuilder( { color: true, sway: true } );
	const H = 13 + r() * 3;
	const swayAt = ( p ) => Math.max( 0, p.y - 4 ) / H * 0.25;
	bark.setColor( new THREE.Color().setRGB( 0.85, 0.62, 0.5 ) ); // reddish sugi bark
	const lx = ( r() - 0.5 ) * 0.3, lz = ( r() - 0.5 ) * 0.3;
	tube( bark, [ new THREE.Vector3( 0, - 0.4, 0 ), new THREE.Vector3( lx * 0.3, H * 0.3, lz * 0.3 ), new THREE.Vector3( lx * 0.7, H * 0.7, lz * 0.7 ), new THREE.Vector3( lx, H, lz ) ], [ 0.42, 0.3, 0.17, 0.04 ], hi ? 8 : 5, swayAt );
	const crownBase = H * ( 0.3 + r() * 0.08 );
	const step = hi ? 0.62 : 1.25;
	const a = new THREE.Vector3(), b2 = new THREE.Vector3(), c = new THREE.Vector3(), d = new THREE.Vector3();
	const spray = ( base, tip, w, nn, swayW, crossed ) => {

		const dir = tip.clone().sub( base ).normalize();
		const side = new THREE.Vector3().crossVectors( dir, _up );
		if ( side.lengthSq() < 1e-4 ) side.set( 1, 0, 0 );
		side.normalize();
		a.copy( base ).addScaledVector( side, - w * 0.18 ); b2.copy( base ).addScaledVector( side, w * 0.18 );
		c.copy( tip ).addScaledVector( side, w * 0.5 ); d.copy( tip ).addScaledVector( side, - w * 0.5 );
		card( cards, a, b2, c, d, [ 0, 0, 1, 1 ], nn, swayW );
		if ( crossed ) {

			const vside = new THREE.Vector3().crossVectors( side, dir ).normalize();
			a.copy( base ).addScaledVector( vside, - w * 0.12 ); b2.copy( base ).addScaledVector( vside, w * 0.12 );
			c.copy( tip ).addScaledVector( vside, w * 0.32 ); d.copy( tip ).addScaledVector( vside, - w * 0.32 );
			card( cards, a, b2, c, d, [ 0, 0, 1, 1 ], nn, swayW );

		}

	};

	for ( let y = crownBase; y < H - 0.6; y += step * ( 0.85 + r() * 0.3 ) ) {

		const t = ( y - crownBase ) / ( H - crownBase );
		// narrow cone, slightly bellied low down
		const R = 2.7 * Math.pow( 1 - t, 0.9 ) * ( 1 + 0.15 * Math.sin( t * Math.PI ) ) + 0.45;
		const n = hi ? 7 : 5;
		const trunk = new THREE.Vector3( lx * y / H, y, lz * y / H );
		for ( let k = 0; k < n; k ++ ) {

			const az = ( k / n ) * Math.PI * 2 + y * 2.3 + r() * 0.6;
			const out = new THREE.Vector3( Math.cos( az ), 0, Math.sin( az ) );
			const len = R * ( 0.8 + r() * 0.4 );
			const droop = len * ( 0.3 + r() * 0.25 ) * ( 1 - t * 0.5 );
			const base = trunk.clone().addScaledVector( out, 0.08 ).add( new THREE.Vector3( 0, 0.25, 0 ) );
			const tip = base.clone().addScaledVector( out, len ).add( new THREE.Vector3( 0, - droop, 0 ) );
			const w = ( 0.9 + len * 0.55 ) * ( hi ? 1 : 1.25 );
			const nn = out.clone().multiplyScalar( 0.6 ).add( new THREE.Vector3( 0, 0.5, 0 ) ).normalize();
			// lower, inner tiers are shaded by the crown above them
			const tone = ( 0.72 + r() * 0.25 ) * ( 0.8 + t * 0.25 );
			cards.setColor( new THREE.Color().setRGB( tone * 0.92, tone, tone * 0.95 ) );
			// always crossed: a lone near-horizontal card is edge-on from the
			// road and the tree reads as a bare pole
			spray( base, tip, w, nn, 0.3 + t * 0.5, true );

		}

	}

	// leader tuft: short sprays curving up around the top of the trunk
	const top = new THREE.Vector3( lx, H, lz );
	const nTop = hi ? 9 : 5;
	for ( let k = 0; k < nTop; k ++ ) {

		const az = ( k / nTop ) * Math.PI * 2 + r() * 0.5;
		const out = new THREE.Vector3( Math.cos( az ), 0, Math.sin( az ) );
		const y = H - 1.6 + ( k / nTop ) * 1.3;
		const base = new THREE.Vector3( lx * y / H, y, lz * y / H );
		const tip = base.clone().addScaledVector( out, 0.5 + r() * 0.35 ).add( new THREE.Vector3( 0, 1.2 + r() * 0.6, 0 ) );
		const nn = out.clone().multiplyScalar( 0.5 ).add( new THREE.Vector3( 0, 0.7, 0 ) ).normalize();
		const tone = 0.95 + r() * 0.15;
		cards.setColor( new THREE.Color().setRGB( tone * 0.92, tone, tone * 0.95 ) );
		spray( base, tip, 1.0, nn, 0.8, true );

	}

	spray( top.clone().add( new THREE.Vector3( 0, - 0.9, 0 ) ), top.clone().add( new THREE.Vector3( 0, 1.1, 0 ) ), 0.9, _up, 0.9, true );
	return { bark: bark.build(), cards: cards.build() };

}

let _templates = null;
export function makePhotoTreeTemplates() {

	return _templates ??= {
		sakura: [ [ sakura( 11, true ), sakura( 12, true ), sakura( 13, true ) ], [ sakura( 11, false ), sakura( 12, false ), sakura( 13, false ) ] ],
		cedar: [ [ cedar( 21, true ), cedar( 22, true ) ], [ cedar( 21, false ), cedar( 22, false ) ] ]
	};

}

// Append one template, transformed and tinted, into the chunk builders.
export function addPhotoTree( B, tpl, matrix, tint ) {

	for ( const [ part, builder ] of [ [ 'bark', B.bark ], [ 'cards', B.cards ] ] ) {

		const g = tpl[ part ];
		const col = g.attributes.color, sw = g.attributes.sway;
		const c = new THREE.Color();
		builder.addGeometry( g, matrix, {
			colorFn: ( v, i ) => c.setRGB( col.getX( i ) * tint.r, col.getY( i ) * tint.g, col.getZ( i ) * tint.b ),
			swayFn: ( v, i ) => sw.getX( i )
		} );

	}

}

// Far-LOD impostor of a template: the tree drawn side-on into a canvas (each
// foliage card's atlas image affine-mapped onto its triangle, bark filled,
// back to front), shown on two crossed upright planes, each a front and a
// back quad so a single-sided material can give both faces rounded,
// crown-shaped normals. 8 triangles in place of ~200-560 per tree.
const _ia = new THREE.Vector3(), _ib = new THREE.Vector3(), _ic = new THREE.Vector3();
export function makeImpostor( tpl, atlasImage, { px = 512 } = {} ) {

	const box = new THREE.Box3();
	for ( const g of [ tpl.bark, tpl.cards ] ) box.union( new THREE.Box3().setFromBufferAttribute( g.attributes.position ) );
	const E = Math.max( - box.min.x, box.max.x, - box.min.z, box.max.z );
	const y0 = box.min.y, y1 = box.max.y;
	const s = px / Math.max( 2 * E, y1 - y0 );
	const W = Math.ceil( 2 * E * s ), H = Math.ceil( ( y1 - y0 ) * s );
	const canvas = document.createElement( 'canvas' );
	canvas.width = W; canvas.height = H;
	const ctx = canvas.getContext( '2d' );
	const IW = atlasImage.width, IH = atlasImage.height;
	const toX = ( x ) => ( x + E ) * s, toY = ( y ) => ( y1 - y ) * s;
	const tris = [];
	for ( const [ part, g ] of [ [ 'bark', tpl.bark ], [ 'cards', tpl.cards ] ] ) {

		const P = g.attributes.position, U = g.attributes.uv, C = g.attributes.color, I = g.index.array;
		for ( let k = 0; k < I.length; k += 3 ) {

			const a = I[ k ], b = I[ k + 1 ], c = I[ k + 2 ];
			_ia.fromBufferAttribute( P, a ); _ib.fromBufferAttribute( P, b ); _ic.fromBufferAttribute( P, c );
			const tone = ( C.getX( a ) + C.getY( a ) + C.getZ( a ) ) / 3;
			tris.push( {
				part, z: ( _ia.z + _ib.z + _ic.z ) / 3, tone,
				col: [ C.getX( a ), C.getY( a ), C.getZ( a ) ],
				d: [ toX( _ia.x ), toY( _ia.y ), toX( _ib.x ), toY( _ib.y ), toX( _ic.x ), toY( _ic.y ) ],
				u: [ U.getX( a ) * IW, ( 1 - U.getY( a ) ) * IH, U.getX( b ) * IW, ( 1 - U.getY( b ) ) * IH, U.getX( c ) * IW, ( 1 - U.getY( c ) ) * IH ]
			} );

		}

	}

	// painter's order: the camera looks down -z, so the far side goes first
	tris.sort( ( p, q ) => p.z - q.z );
	const hasFilter = 'filter' in ctx;
	const bark = new THREE.Color();
	for ( const t of tris ) {

		const [ x0, yy0, x1, yy1, x2, yy2 ] = t.d;
		const area = ( x1 - x0 ) * ( yy2 - yy0 ) - ( x2 - x0 ) * ( yy1 - yy0 );
		if ( Math.abs( area ) < 0.5 ) continue; // edge-on
		// grow the clip a little about the centroid so a quad's two halves meet
		const cx = ( x0 + x1 + x2 ) / 3, cy = ( yy0 + yy1 + yy2 ) / 3;
		const grow = ( x, y ) => {

			const dx = x - cx, dy = y - cy, l = Math.hypot( dx, dy ) || 1;
			return [ x + dx / l * 0.6, y + dy / l * 0.6 ];

		};

		ctx.save();
		ctx.beginPath();
		ctx.moveTo( ...grow( x0, yy0 ) ); ctx.lineTo( ...grow( x1, yy1 ) ); ctx.lineTo( ...grow( x2, yy2 ) );
		ctx.closePath();
		if ( t.part === 'bark' ) {

			// mean bark albedo is dark; the vertex colour carries the hue
			bark.setRGB( t.col[ 0 ] * 0.16, t.col[ 1 ] * 0.16, t.col[ 2 ] * 0.16 );
			ctx.fillStyle = bark.getStyle();
			ctx.fill();
			ctx.restore();
			continue;

		}

		ctx.clip();
		const [ u0, v0, u1, v1, u2, v2 ] = t.u;
		const du1 = u1 - u0, dv1 = v1 - v0, du2 = u2 - u0, dv2 = v2 - v0;
		const det = du1 * dv2 - du2 * dv1;
		if ( Math.abs( det ) > 1e-6 ) {

			const dx1 = x1 - x0, dy1 = yy1 - yy0, dx2 = x2 - x0, dy2 = yy2 - yy0;
			const a = ( dx1 * dv2 - dx2 * dv1 ) / det, c = ( dx2 * du1 - dx1 * du2 ) / det;
			const b = ( dy1 * dv2 - dy2 * dv1 ) / det, d = ( dy2 * du1 - dy1 * du2 ) / det;
			ctx.setTransform( a, b, c, d, x0 - a * u0 - c * v0, yy0 - b * u0 - d * v0 );
			if ( hasFilter ) ctx.filter = `brightness(${ Math.pow( t.tone, 1 / 2.2 ).toFixed( 3 ) })`;
			ctx.drawImage( atlasImage, 0, 0 );

		}

		ctx.restore();

	}

	// geometry: two crossed planes, front + back quads
	const B = new GeoBuilder( { color: true, sway: true } );
	B.setColor( new THREE.Color( 1, 1, 1 ) ).setSway( 0 );
	const vBot = 1 - ( y1 - y0 ) * s / H, uR = 2 * E * s / W;
	const n = new THREE.Vector3();
	for ( const ang of [ 0, Math.PI / 2 ] ) {

		const hx = Math.cos( ang ), hz = - Math.sin( ang ); // plane's horizontal axis
		const nx = - hz, nz = hx; // plane normal (horizontal)
		for ( const face of [ 1, - 1 ] ) {

			const corner = ( t, top ) => {

				// rounded crown: corners lean out sideways, down at the foot,
				// up at the top, and toward the viewer's side of the plane
				n.set( hx * t * 0.7 + nx * face * 0.75, top ? 0.75 : - 0.25, hz * t * 0.7 + nz * face * 0.75 ).normalize();
				return B.vertexN( hx * E * t, top ? y1 : y0, hz * E * t, ( t + 1 ) / 2 * uR, top ? 1 : vBot, n.x, n.y, n.z );

			};

			const l = face, r = - face; // keep each quad counter-clockwise from its own side
			B.quad( corner( - l, false ), corner( - r, false ), corner( - r, true ), corner( - l, true ) );

		}

	}

	return { canvas, cards: B.build() };

}
