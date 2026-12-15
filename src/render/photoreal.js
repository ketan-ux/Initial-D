import * as THREE from 'three/webgpu';
import {
	pass, mrt, output, normalView, packNormalToRGB, unpackRGBToNormal, metalness, roughness, velocity,
	sample, vec2, vec3, vec4, float, uniform, texture, uv, positionWorld, normalWorld, attribute, vertexColor,
	mix, step, smoothstep, select, triplanarTexture, bumpMap, normalMap, positionLocal, sin, max, min,
	blendColor, materialColor, normalLocal, dFdx, dFdy, log2
} from 'three/tsl';
import { ao } from 'three/addons/tsl/display/GTAONode.js';
import { ssr } from 'three/addons/tsl/display/SSRNode.js';
import { bloom } from 'three/addons/tsl/display/BloomNode.js';
import { traa } from 'three/addons/tsl/display/TRAANode.js';
import { SkyMesh } from 'three/addons/objects/SkyMesh.js';
import { uTime, uWind } from './toon.js';

// ---------------------------------------------------------------------------
// Photoreal look. Everything here is built procedurally at load time (no
// downloads): tileable PBR textures painted from fractal noise, physically
// based material factories, a physical sky that also lights the scene
// (image-based lighting), and the post stack (ambient occlusion, screen-
// space reflections, bloom, temporal anti-aliasing).
// ---------------------------------------------------------------------------

// Golden hour on the pass: the sun sits ~9° above the ridge line.
export const SUN_DIR = new THREE.Vector3( - 0.42, 0.16, - 0.89 ).normalize();
export const SUN_COLOR = new THREE.Color().setRGB( 1.0, 0.8, 0.6 );
export const HAZE_COLOR = new THREE.Color().setRGB( 0.34, 0.3, 0.29 ); // aerial perspective (linear)
// weather drives these (0 = dry/calm)
export const uWet = uniform( 0 ); // surface wetness 0..1
export const uPuddles = uniform( 0 ); // standing water 0..1
export const uSnowCover = uniform( 0 );
export const uSunLight = uniform( 1 ); // direct sun strength (weather): scales the backlit glow

// ---------------------------------------------------------------- noise ----

function rng( seed ) {

	let s = seed >>> 0;
	return () => {

		s = ( s + 0x6D2B79F5 ) >>> 0;
		let t = s;
		t = Math.imul( t ^ ( t >>> 15 ), t | 1 );
		t ^= t + Math.imul( t ^ ( t >>> 7 ), t | 61 );
		return ( ( t ^ ( t >>> 14 ) ) >>> 0 ) / 4294967296;

	};

}

// Tileable value noise with a lattice that wraps at `period`.
function valueNoise( seed, period ) {

	const r = rng( seed );
	const g = new Float32Array( period * period );
	for ( let i = 0; i < g.length; i ++ ) g[ i ] = r();
	const at = ( x, y ) => g[ ( ( y % period + period ) % period ) * period + ( ( x % period + period ) % period ) ];
	return ( x, y ) => {

		const xi = Math.floor( x ), yi = Math.floor( y );
		let fx = x - xi, fy = y - yi;
		fx = fx * fx * ( 3 - 2 * fx ); fy = fy * fy * ( 3 - 2 * fy );
		const a = at( xi, yi ), b = at( xi + 1, yi ), c = at( xi, yi + 1 ), d = at( xi + 1, yi + 1 );
		return a + ( b - a ) * fx + ( c - a ) * fy + ( a - b - c + d ) * fx * fy;

	};

}

// Fractal noise over a W x W texture that tiles seamlessly.
function fbmField( W, seed, baseFreq, octaves, gain = 0.5 ) {

	const out = new Float32Array( W * W );
	const layers = [];
	for ( let o = 0; o < octaves; o ++ ) layers.push( { n: valueNoise( seed + o * 101, baseFreq << o ), f: ( baseFreq << o ) / W, a: Math.pow( gain, o ) } );
	let norm = 0;
	for ( const l of layers ) norm += l.a;
	for ( let y = 0; y < W; y ++ ) for ( let x = 0; x < W; x ++ ) {

		let v = 0;
		for ( const l of layers ) v += l.n( x * l.f, y * l.f ) * l.a;
		out[ y * W + x ] = v / norm;

	}

	return out;

}

// Worley-ish cell field (distance to nearest jittered point), tileable.
function cellField( W, seed, cells ) {

	const r = rng( seed );
	const pts = [];
	for ( let j = 0; j < cells; j ++ ) for ( let i = 0; i < cells; i ++ ) pts.push( [ ( i + r() ) / cells, ( j + r() ) / cells ] );
	const out = new Float32Array( W * W );
	for ( let y = 0; y < W; y ++ ) for ( let x = 0; x < W; x ++ ) {

		const u = x / W, v = y / W;
		const ci = Math.floor( u * cells ), cj = Math.floor( v * cells );
		let d1 = 9, d2 = 9;
		for ( let dj = - 1; dj <= 1; dj ++ ) for ( let di = - 1; di <= 1; di ++ ) {

			const ii = ( ci + di + cells ) % cells, jj = ( cj + dj + cells ) % cells;
			const p = pts[ jj * cells + ii ];
			let dx = p[ 0 ] + ( ci + di - ii ) / cells - u, dy = p[ 1 ] + ( cj + dj - jj ) / cells - v;
			// wrap
			dx = dx - Math.round( dx ); dy = dy - Math.round( dy );
			const d = Math.hypot( dx, dy );
			if ( d < d1 ) {

				d2 = d1; d1 = d;

			} else if ( d < d2 ) d2 = d;

		}

		out[ y * W + x ] = ( d2 - d1 ) * cells; // ~0 on cell borders (cracks), larger inside

	}

	return out;

}

function toTexture( W, H, fill, { srgb = true, repeat = true, mips = true } = {} ) {

	const c = document.createElement( 'canvas' );
	c.width = W; c.height = H;
	const ctx = c.getContext( '2d' );
	const img = ctx.createImageData( W, H );
	const d = img.data;
	for ( let y = 0; y < H; y ++ ) for ( let x = 0; x < W; x ++ ) {

		const p = fill( x, y );
		const i = ( y * W + x ) * 4;
		d[ i ] = p[ 0 ] * 255; d[ i + 1 ] = p[ 1 ] * 255; d[ i + 2 ] = p[ 2 ] * 255; d[ i + 3 ] = ( p[ 3 ] ?? 1 ) * 255;

	}

	ctx.putImageData( img, 0, 0 );
	return canvasTex( c, { srgb, repeat, mips } );

}

function canvasTex( c, { srgb = true, repeat = true, mips = true } = {} ) {

	const t = new THREE.CanvasTexture( c );
	t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
	if ( repeat ) t.wrapS = t.wrapT = THREE.RepeatWrapping;
	t.anisotropy = 8;
	t.generateMipmaps = mips;
	t.needsUpdate = true;
	return t;

}

// Normal map (tangent space, linear data) from a tileable height field.
function normalFromHeight( h, W, strength ) {

	const at = ( x, y ) => h[ ( ( y + W ) % W ) * W + ( ( x + W ) % W ) ];
	return toTexture( W, W, ( x, y ) => {

		const dx = ( at( x + 1, y ) - at( x - 1, y ) ) * strength;
		const dy = ( at( x, y + 1 ) - at( x, y - 1 ) ) * strength;
		const l = Math.hypot( dx, dy, 1 );
		return [ ( - dx / l ) * 0.5 + 0.5, ( dy / l ) * 0.5 + 0.5, 1 / l * 0.5 + 0.5 ];

	}, { srgb: false } );

}

const cache = new Map();
const once = ( key, make ) => {

	if ( ! cache.has( key ) ) cache.set( key, make() );
	return cache.get( key );

};

// ------------------------------------------------------------- textures ----

// Asphalt: dense aggregate, binder, a few pale stones; roughness lower on the
// polished stones; height drives the normal map.
export function asphaltTextures() {

	return once( 'asphalt', () => {

		const W = 512;
		const fine = fbmField( W, 11, 64, 3, 0.6 );
		const mid = fbmField( W, 23, 8, 4 );
		const cells = cellField( W, 7, 48 );
		const r = rng( 5 );
		const stones = new Float32Array( W * W );
		for ( let k = 0; k < 2400; k ++ ) {

			const cx = r() * W, cy = r() * W, rad = 0.6 + r() * 1.8, v = r();
			for ( let y = - 3; y <= 3; y ++ ) for ( let x = - 3; x <= 3; x ++ ) {

				const d = Math.hypot( x, y ) / rad;
				if ( d < 1 ) {

					const i = ( ( Math.floor( cy + y ) + W ) % W ) * W + ( ( Math.floor( cx + x ) + W ) % W );
					stones[ i ] = Math.max( stones[ i ], ( 1 - d * d ) * ( 0.5 + v * 0.5 ) );

				}

			}

		}

		const height = new Float32Array( W * W );
		for ( let i = 0; i < height.length; i ++ ) height[ i ] = fine[ i ] * 0.55 + Math.min( 1, cells[ i ] * 1.3 ) * 0.25 + stones[ i ] * 0.6;
		const albedo = toTexture( W, W, ( x, y ) => {

			const i = y * W + x;
			let g = 0.16 + fine[ i ] * 0.07 + ( mid[ i ] - 0.5 ) * 0.06 + stones[ i ] * 0.16;
			g = Math.max( 0.05, g );
			return [ g * 1.0, g * 0.99, g * 0.97 ];

		} );
		const rough = toTexture( W, W, ( x, y ) => {

			const i = y * W + x;
			const v = 0.92 - stones[ i ] * 0.3 - ( mid[ i ] - 0.5 ) * 0.12;
			return [ v, v, v ];

		}, { srgb: false } );
		return { albedo, rough, normal: normalFromHeight( height, W, 2.2 ) };

	} );

}

// Low-frequency mask for puddles / wet patches (tiles every ~40 m).
export function puddleMask() {

	return once( 'puddle', () => {

		const W = 256;
		const f = fbmField( W, 77, 4, 4, 0.55 );
		return toTexture( W, W, ( x, y ) => {

			const v = f[ y * W + x ];
			return [ v, v, v ];

		}, { srgb: false } );

	} );

}

// Ground detail: grass/soil/stone variation (multiplier around 1) + height.
export function groundTextures() {

	return once( 'ground', () => {

		const W = 512;
		const blades = fbmField( W, 31, 128, 2, 0.7 );
		const clumps = fbmField( W, 41, 16, 4 );
		const pebbles = cellField( W, 3, 40 );
		const detail = toTexture( W, W, ( x, y ) => {

			const i = y * W + x;
			const v = 0.72 + blades[ i ] * 0.38 + ( clumps[ i ] - 0.5 ) * 0.35;
			return [ v, v * 1.01, v * 0.96 ];

		} );
		const height = new Float32Array( W * W );
		for ( let i = 0; i < height.length; i ++ ) height[ i ] = blades[ i ] * 0.6 + clumps[ i ] * 0.3 + Math.min( 1, pebbles[ i ] ) * 0.2;
		return { detail, heightTex: toTexture( W, W, ( x, y ) => {

			const v = height[ y * W + x ];
			return [ v, v, v ];

		}, { srgb: false } ) };

	} );

}

// Rock: layered strata + cracks.
export function rockTextures() {

	return once( 'rock', () => {

		const W = 512;
		const f = fbmField( W, 91, 8, 6, 0.55 );
		const cr = cellField( W, 19, 10 );
		const h = new Float32Array( W * W );
		for ( let i = 0; i < h.length; i ++ ) h[ i ] = f[ i ] * 0.8 + Math.min( 1, cr[ i ] * 2 ) * 0.4;
		const albedo = toTexture( W, W, ( x, y ) => {

			const i = y * W + x;
			const v = 0.3 + f[ i ] * 0.35 - ( 1 - Math.min( 1, cr[ i ] * 3 ) ) * 0.12;
			return [ v * 1.02, v, v * 0.95 ];

		} );
		return { albedo, normal: normalFromHeight( h, W, 3.5 ) };

	} );

}

// Bark: vertical fissures (sakura bark also has horizontal lenticels).
export function barkTextures() {

	return once( 'bark', () => {

		const W = 256;
		const n = valueNoise( 13, 16 ), n2 = valueNoise( 17, 64 );
		const h = new Float32Array( W * W );
		for ( let y = 0; y < W; y ++ ) for ( let x = 0; x < W; x ++ ) {

			const u = x / W * 16, v = y / W * 4;
			let fiss = Math.abs( Math.sin( ( u + n( u * 0.5, v ) * 3 ) * Math.PI ) );
			fiss = Math.pow( fiss, 0.35 );
			const lent = Math.pow( Math.abs( Math.sin( y / W * 64 * Math.PI + n2( x / W * 64, y / W * 64 ) * 2 ) ), 18 );
			h[ y * W + x ] = fiss * 0.8 + n2( x / W * 64, y / W * 64 ) * 0.3 - lent * 0.25;

		}

		const albedo = toTexture( W, W, ( x, y ) => {

			const v = h[ y * W + x ];
			const g = 0.12 + v * 0.16;
			return [ g * 1.05, g * 0.9, g * 0.82 ];

		} );
		return { albedo, normal: normalFromHeight( h, W, 4 ) };

	} );

}

// Leather (racing gloves): pebbled grain + optional perforation rows.
export function leatherTextures() {

	return once( 'leather', () => {

		const W = 256;
		const grain = cellField( W, 29, 46 );
		const fine = fbmField( W, 37, 64, 2 );
		const h = new Float32Array( W * W );
		for ( let y = 0; y < W; y ++ ) for ( let x = 0; x < W; x ++ ) {

			const i = y * W + x;
			let v = Math.min( 1, grain[ i ] * 1.6 ) * 0.7 + fine[ i ] * 0.3;
			// perforations in the right half (finger panels sample u > 0.5)
			if ( x > W / 2 ) {

				const px = ( x % 16 ) - 8, py = ( y % 16 ) - 8;
				if ( Math.hypot( px, py ) < 2.2 ) v -= 0.9;

			}

			h[ i ] = v;

		}

		return { normal: normalFromHeight( h, W, 2.5 ), rough: toTexture( W, W, ( x, y ) => {

			const v = 0.5 + h[ y * W + x ] * 0.25;
			return [ v, v, v ];

		}, { srgb: false } ) };

	} );

}

// Sakura blossom cluster card (RGBA, alpha-tested): twigs with dense five-
// petal flowers, pink at the base, near white at the tips, yellow stamens,
// a few young red-green leaves. Four variants in the quadrants of a 1024².
export function blossomAtlas() {

	return once( 'blossom', () => {

		const S = 1024, Q = S / 2;
		const c = document.createElement( 'canvas' );
		c.width = c.height = S;
		const ctx = c.getContext( '2d' );
		const r = rng( 8 );
		const flower = ( x, y, size, rot, tint ) => {

			for ( let p = 0; p < 5; p ++ ) {

				const a = rot + p * Math.PI * 2 / 5;
				ctx.save();
				ctx.translate( x, y );
				ctx.rotate( a );
				const g = ctx.createLinearGradient( 0, 0, 0, - size );
				g.addColorStop( 0, `rgb(${ 236 + tint * 10 },${ 128 + tint * 40 },${ 168 + tint * 30 })` );
				g.addColorStop( 0.45, `rgb(${ 250 },${ 205 + tint * 25 },${ 222 + tint * 18 })` );
				g.addColorStop( 1, 'rgb(255,244,248)' );
				ctx.fillStyle = g;
				ctx.beginPath();
				// petal with the characteristic notch at the tip
				ctx.moveTo( 0, 0 );
				ctx.bezierCurveTo( size * 0.55, - size * 0.25, size * 0.5, - size * 0.95, size * 0.12, - size );
				ctx.lineTo( 0, - size * 0.86 );
				ctx.lineTo( - size * 0.12, - size );
				ctx.bezierCurveTo( - size * 0.5, - size * 0.95, - size * 0.55, - size * 0.25, 0, 0 );
				ctx.fill();
				ctx.strokeStyle = 'rgba(200,110,150,0.25)';
				ctx.lineWidth = 0.6;
				ctx.beginPath(); ctx.moveTo( 0, - size * 0.1 ); ctx.lineTo( 0, - size * 0.7 ); ctx.stroke();
				ctx.restore();

			}

			ctx.fillStyle = 'rgb(205,80,110)';
			ctx.beginPath(); ctx.arc( x, y, size * 0.18, 0, Math.PI * 2 ); ctx.fill();
			for ( let s = 0; s < 9; s ++ ) {

				const a = r() * Math.PI * 2, d = size * ( 0.22 + r() * 0.2 );
				ctx.fillStyle = r() < 0.5 ? 'rgb(240,205,90)' : 'rgb(225,170,70)';
				ctx.beginPath(); ctx.arc( x + Math.cos( a ) * d, y + Math.sin( a ) * d, size * 0.05, 0, Math.PI * 2 ); ctx.fill();

			}

		};

		for ( let q = 0; q < 4; q ++ ) {

			const ox = ( q % 2 ) * Q, oy = Math.floor( q / 2 ) * Q;
			ctx.save();
			ctx.beginPath(); ctx.rect( ox, oy, Q, Q ); ctx.clip();
			// twigs
			ctx.strokeStyle = 'rgb(58,36,34)';
			ctx.lineCap = 'round';
			const tips = [];
			const twig = ( x, y, a, len, w, depth ) => {

				const x2 = x + Math.cos( a ) * len, y2 = y + Math.sin( a ) * len;
				ctx.lineWidth = w;
				ctx.beginPath(); ctx.moveTo( x, y ); ctx.quadraticCurveTo( ( x + x2 ) / 2 + ( r() - 0.5 ) * 20, ( y + y2 ) / 2 + ( r() - 0.5 ) * 20, x2, y2 ); ctx.stroke();
				tips.push( [ ( x + x2 ) / 2, ( y + y2 ) / 2 ], [ x2, y2 ] );
				if ( depth > 0 ) for ( let k = 0; k < 2; k ++ ) twig( x2, y2, a + ( r() - 0.5 ) * 1.4, len * 0.66, w * 0.62, depth - 1 );

			};

			twig( ox + Q * 0.5, oy + Q * 0.98, - Math.PI / 2 + ( r() - 0.5 ) * 0.4, Q * 0.34, 9, 3 );
			// flowers clustered along twigs (umbels of 3-5)
			for ( const [ tx, ty ] of tips ) {

				const n = 3 + Math.floor( r() * 4 );
				for ( let k = 0; k < n; k ++ ) {

					const a = r() * Math.PI * 2, d = 6 + r() * 26;
					flower( tx + Math.cos( a ) * d, ty + Math.sin( a ) * d, 13 + r() * 9, r() * 6, r() );

				}

			}

			// filler blossoms toward the crown of the card
			for ( let k = 0; k < 70; k ++ ) {

				const a = r() * Math.PI * 2, d = Math.sqrt( r() ) * Q * 0.36;
				flower( ox + Q * 0.5 + Math.cos( a ) * d, oy + Q * 0.42 + Math.sin( a ) * d * 0.9, 11 + r() * 9, r() * 6, r() );

			}

			// young leaves
			for ( let k = 0; k < 10; k ++ ) {

				const a = r() * Math.PI * 2, d = Math.sqrt( r() ) * Q * 0.38;
				ctx.save();
				ctx.translate( ox + Q * 0.5 + Math.cos( a ) * d, oy + Q * 0.45 + Math.sin( a ) * d );
				ctx.rotate( r() * 6 );
				ctx.fillStyle = r() < 0.5 ? 'rgb(120,70,40)' : 'rgb(95,105,45)';
				ctx.beginPath(); ctx.ellipse( 0, 0, 5, 13, 0, 0, Math.PI * 2 ); ctx.fill();
				ctx.restore();

			}

			ctx.restore();

		}

		return canvasTex( c, { repeat: false } );

	} );

}

// Japanese cedar (sugi) needle spray card: dense awl-shaped needles on
// drooping branchlets, dark blue-green with lighter new growth.
export function needleAtlas() {

	return once( 'needles', () => {

		// Sugi (Japanese cedar) spray: a main stem carrying dense rope-like
		// branchlets clad in short awl needles, so the card reads as a solid,
		// clumpy mass from a distance (thin lone needles vanish in the mips).
		const S = 512;
		const c = document.createElement( 'canvas' );
		c.width = c.height = S;
		const ctx = c.getContext( '2d' );
		const r = rng( 21 );
		ctx.lineCap = 'round';
		const green = ( k ) => {

			const g = 46 + r() * 26 + k * 30;
			return `rgb(${ 20 + k * 14 + r() * 6 },${ g },${ 40 + k * 15 + r() * 8 })`;

		};

		// one rope: a dark core stroke, then layers of needle ticks around it
		const rope = ( x, y, a, len, w ) => {

			const x2 = x + Math.cos( a ) * len, y2 = y + Math.sin( a ) * len;
			ctx.strokeStyle = 'rgb(20,40,30)';
			ctx.lineWidth = w * 0.9;
			ctx.beginPath(); ctx.moveTo( x, y ); ctx.lineTo( x2, y2 ); ctx.stroke();
			const steps = Math.max( 2, Math.floor( len / 1.6 ) );
			for ( let k = 0; k < steps; k ++ ) {

				const t = k / steps, px = x + ( x2 - x ) * t, py = y + ( y2 - y ) * t;
				const taper = 1 - t * 0.45;
				for ( const side of [ - 1, 1 ] ) {

					const na = a + side * ( 0.5 + r() * 0.7 ), nl = w * ( 0.7 + r() * 0.5 ) * taper;
					// shade: underside dark, top side and tips lighter (new growth)
					ctx.strokeStyle = green( ( side < 0 ? 0.2 : 0.7 ) + ( t > 0.8 ? 0.6 : 0 ) );
					ctx.lineWidth = 2.2;
					ctx.beginPath(); ctx.moveTo( px, py ); ctx.lineTo( px + Math.cos( na ) * nl, py + Math.sin( na ) * nl ); ctx.stroke();

				}

			}

		};

		// main stem, top centre (card base) down to the tip, branchlets fanning
		// out wider toward the tip to fill the trapezoid card
		const x0 = S * 0.5, y0 = S * 0.03, L = S * 0.92;
		ctx.strokeStyle = 'rgb(70,50,35)';
		ctx.lineWidth = 5;
		ctx.beginPath(); ctx.moveTo( x0, y0 ); ctx.lineTo( x0, y0 + L ); ctx.stroke();
		for ( let y = y0 + 10; y < y0 + L - 10; y += 9 ) {

			const t = ( y - y0 ) / L;
			for ( const side of [ - 1, 1 ] ) {

				const a = Math.PI / 2 - side * ( 0.75 + r() * 0.45 );
				const len = ( 40 + t * 150 ) * ( 0.75 + r() * 0.5 );
				const w = 9 + r() * 4;
				rope( x0 + ( r() - 0.5 ) * 4, y, a, len, w );
				// a forked sub-branchlet halfway out
				if ( r() < 0.7 ) {

					const f = 0.35 + r() * 0.3;
					rope( x0 + Math.cos( a ) * len * f, y + Math.sin( a ) * len * f, a + side * ( 0.4 + r() * 0.3 ), len * 0.45, w * 0.85 );

				}

			}

		}

		rope( x0, y0 + L * 0.7, Math.PI / 2, L * 0.28, 12 );
		return canvasTex( c, { repeat: false } );

	} );

}

// A single cherry petal (falling petals, ground litter).
export function petalSprite() {

	return once( 'petal', () => {

		const S = 128;
		const c = document.createElement( 'canvas' );
		c.width = c.height = S;
		const ctx = c.getContext( '2d' );
		ctx.translate( S / 2, S * 0.95 );
		const g = ctx.createLinearGradient( 0, 0, 0, - S * 0.9 );
		g.addColorStop( 0, 'rgb(236,140,175)' );
		g.addColorStop( 0.4, 'rgb(252,210,226)' );
		g.addColorStop( 1, 'rgb(255,246,249)' );
		ctx.fillStyle = g;
		const s = S * 0.9;
		ctx.beginPath();
		ctx.moveTo( 0, 0 );
		ctx.bezierCurveTo( s * 0.5, - s * 0.22, s * 0.48, - s * 0.95, s * 0.12, - s );
		ctx.lineTo( 0, - s * 0.87 );
		ctx.lineTo( - s * 0.12, - s );
		ctx.bezierCurveTo( - s * 0.48, - s * 0.95, - s * 0.5, - s * 0.22, 0, 0 );
		ctx.fill();
		ctx.strokeStyle = 'rgba(210,120,160,0.35)';
		for ( const a of [ - 0.25, 0, 0.25 ] ) {

			ctx.beginPath(); ctx.moveTo( 0, - s * 0.05 ); ctx.quadraticCurveTo( s * a * 0.6, - s * 0.5, s * a, - s * 0.8 ); ctx.stroke();

		}

		return canvasTex( c, { repeat: false } );

	} );

}

// Grass tuft card: many thin blades, darker at the base.
export function grassAtlas() {

	return once( 'grass', () => {

		const S = 256;
		const c = document.createElement( 'canvas' );
		c.width = c.height = S;
		const ctx = c.getContext( '2d' );
		const r = rng( 44 );
		for ( let k = 0; k < 140; k ++ ) {

			const x = S * ( 0.1 + r() * 0.8 ), h = S * ( 0.35 + r() * 0.6 ), lean = ( r() - 0.5 ) * S * 0.25;
			const g = ctx.createLinearGradient( 0, S, 0, S - h );
			const tone = r();
			g.addColorStop( 0, 'rgb(38,52,22)' );
			g.addColorStop( 1, tone < 0.15 ? 'rgb(170,160,95)' : `rgb(${ 95 + tone * 40 },${ 128 + tone * 30 },${ 52 + tone * 20 })` );
			ctx.fillStyle = g;
			const w = 1.5 + r() * 2.5;
			ctx.beginPath();
			ctx.moveTo( x - w, S );
			ctx.quadraticCurveTo( x + lean * 0.3, S - h * 0.6, x + lean, S - h );
			ctx.quadraticCurveTo( x + lean * 0.3 + w * 0.5, S - h * 0.6, x + w, S );
			ctx.fill();

		}

		return canvasTex( c, { repeat: false } );

	} );

}

// ------------------------------------------------------------ materials ----

const sway = ( mat, amount = 1 ) => {

	const sw = attribute( 'sway', 'float' );
	const phase = positionLocal.x.mul( 0.13 ).add( positionLocal.z.mul( 0.11 ) );
	const t = uTime.mul( float( 1.1 ).add( uWind.mul( 0.6 ) ) ).add( phase );
	const off = vec3( sin( t ).mul( 0.18 ), float( 0 ), sin( t.mul( 0.77 ).add( 1.3 ) ).mul( 0.14 ) ).mul( sw ).mul( uWind ).mul( amount );
	mat.positionNode = positionLocal.add( off );

};

// Generic PBR stand-in for toonMaterial() options.
export function pbrMaterial( opts = {} ) {

	const physical = opts.clearcoat != null || opts.sheen != null;
	const M = physical ? THREE.MeshPhysicalNodeMaterial : THREE.MeshStandardNodeMaterial;
	const mat = new M( {
		color: opts.color ?? 0xffffff,
		map: opts.map ?? null,
		vertexColors: !! opts.vertexColors,
		side: opts.side ?? THREE.FrontSide,
		transparent: !! opts.transparent,
		opacity: opts.opacity ?? 1,
		roughness: opts.roughness ?? 0.78,
		metalness: opts.metalness ?? 0
	} );
	if ( physical ) {

		mat.clearcoat = opts.clearcoat ?? 0;
		mat.clearcoatRoughness = opts.clearcoatRoughness ?? 0.05;
		if ( opts.sheen != null ) {

			mat.sheen = opts.sheen; mat.sheenRoughness = 0.6;
			mat.sheenColor = new THREE.Color( 0.4, 0.4, 0.42 );

		}

	}

	if ( opts.glowAttr ) mat.emissiveNode = vertexColor().rgb.mul( attribute( opts.glowAttr, 'float' ) ).mul( 1.6 );
	if ( opts.sway ) sway( mat );
	mat.fog = opts.fog ?? true;
	return mat;

}

// Car paint: livery map under a glossy clear coat. The utility row of the
// livery (trim swatches) gets its own response: chrome is mirror metal,
// rubber and black trim are satin with no clear coat.
export function carPaintMaterial( livery ) {

	const mat = new THREE.MeshPhysicalNodeMaterial( { map: livery } );
	const v = uv();
	const trim = step( v.y, 0.05 );
	const isChrome = trim.mul( step( 0.215, v.x ) ).mul( step( v.x, 0.285 ) );
	mat.metalnessNode = mix( float( 0.12 ), float( 1 ), isChrome );
	mat.roughnessNode = mix( float( 0.32 ), mix( float( 0.62 ), float( 0.1 ), isChrome ), trim );
	mat.clearcoatNode = mix( float( 1 ), float( 0 ), trim );
	mat.clearcoatRoughnessNode = float( 0.035 );
	// wet paint beads up and goes glossier
	mat.roughnessNode = mat.roughnessNode.mul( float( 1 ).sub( uWet.mul( 0.4 ) ) );
	return mat;

}

// Tinted automotive glass: mostly reflection, a little transmission.
export function carGlassMaterial() {

	const mat = new THREE.MeshPhysicalNodeMaterial( {
		color: 0x0c1014, roughness: 0.02, metalness: 0, transparent: true, opacity: 0.62,
		ior: 1.52, specularIntensity: 1, clearcoat: 1, clearcoatRoughness: 0.0
	} );
	mat.depthWrite = false;
	return mat;

}

// Wheels: the `glow` attribute marks the part (-1 tyre, 1 brake disc, 0 rim).
export function wheelMaterial( u ) {

	const mat = new THREE.MeshPhysicalNodeMaterial( { vertexColors: true } );
	const k = attribute( 'glow', 'float' );
	const isTyre = float( 1 ).sub( step( - 0.5, k ) );
	const isDisc = step( 0.5, k );
	const isRim = float( 1 ).sub( isTyre ).sub( isDisc );
	mat.metalnessNode = isRim.mul( 0.9 ).add( isDisc.mul( 0.95 ) );
	// tyre: matte rubber with a fine sidewall ribbing, scuffed by wear
	const rib = sin( positionLocal.y.atan( positionLocal.z ).mul( 180 ) ).mul( 0.5 ).add( 0.5 );
	mat.roughnessNode = isTyre.mul( float( 0.86 ).sub( rib.mul( 0.08 ) ).sub( u.wear.mul( 0.3 ) ) )
		.add( isRim.mul( 0.22 ) ).add( isDisc.mul( 0.38 ) );
	mat.clearcoatNode = isRim.mul( 0.6 );
	// tread: three circumferential grooves plus sipe blocks on the contact face
	const onTread = isTyre.mul( smoothstep( 0.55, 0.25, normalLocal.x.abs() ) );
	const grooves = smoothstep( 0.82, 0.97, sin( positionLocal.x.mul( 190 ) ).abs() );
	const blocks = smoothstep( 0.9, 0.99, sin( positionLocal.y.atan( positionLocal.z ).mul( 70 ) ).abs() ).mul( 0.5 );
	mat.normalNode = bumpMap( grooves.add( blocks ).mul( onTread ).negate(), float( 0.8 ) );
	const extra = vec3( 1.0, 0.35, 0.05 ).mul( k.max( 0 ) ).mul( u.discHeat ).mul( 4.0 );
	mat.emissiveNode = extra;
	return mat;

}

// Road atlas with photoreal response per column: asphalt (tiling aggregate
// detail, normal map, wet/puddle reflections), concrete gutter, block wall,
// galvanised guardrail.
export function roadMaterial( atlas, ATLAS ) {

	const A = asphaltTextures();
	const P = puddleMask();
	const mat = new THREE.MeshStandardNodeMaterial( { map: atlas, vertexColors: true, side: THREE.DoubleSide } );
	const u = uv().x;
	const isAsphalt = step( u, ATLAS.asphalt[ 1 ] );
	const isRail = step( ATLAS.rail[ 0 ], u ).mul( step( u, ATLAS.rail[ 1 ] ) );
	const wuv = positionWorld.xz.mul( 0.28 );
	const detail = texture( A.albedo, wuv ).rgb;
	const baseCol = materialColor.rgb; // atlas × vertex colour handled by colorNode below
	void baseCol;
	// asphalt: keep the atlas markings but swap its painterly grain for the aggregate
	const atlasCol = texture( atlas, uv() ).rgb;
	const markings = smoothstep( 0.32, 0.55, atlasCol.r.add( atlasCol.g ).mul( 0.5 ) ); // painted lines / petals are bright
	const asphaltCol = mix( detail.mul( 1.05 ), atlasCol, markings );
	const puddle = smoothstep( 0.52, 0.62, texture( P, positionWorld.xz.mul( 0.022 ) ).r ).mul( uPuddles ).mul( isAsphalt );
	const wetDarken = float( 1 ).sub( uWet.mul( 0.35 ) ).sub( puddle.mul( 0.25 ) );
	mat.colorNode = vec4( mix( atlasCol, asphaltCol, isAsphalt ).mul( vertexColor().rgb ).mul( wetDarken ), 1 );
	const rough = texture( A.rough, wuv ).r;
	const dryRough = mix( mix( float( 0.88 ), float( 0.38 ), isRail ), rough, isAsphalt );
	mat.roughnessNode = mix( dryRough, dryRough.mul( 0.35 ), uWet ).mul( float( 1 ).sub( puddle.mul( 0.97 ) ) ).max( 0.02 );
	mat.metalnessNode = isRail.mul( 0.75 );
	const nrm = normalMap( texture( A.normal, wuv ), vec2( 0.9 ) );
	mat.normalNode = mix( normalView, nrm, isAsphalt.mul( float( 1 ).sub( puddle ) ) ).normalize();
	mat.emissiveNode = vertexColor().rgb.mul( attribute( 'glow', 'float' ) ).mul( 1.6 );
	mat.fog = true;
	return mat;

}

// Terrain: vertex colour (grass / rock / soil palette) × tiling ground or
// rock detail by slope, bump-mapped, darker and glossier when wet.
export function terrainMaterial() {

	const G = groundTextures();
	const R = rockTextures();
	const mat = new THREE.MeshStandardNodeMaterial( { vertexColors: true, roughness: 0.95 } );
	const steep = smoothstep( 0.55, 0.8, float( 1 ).sub( normalWorld.y ) );
	const gDetail = triplanarTexture( texture( G.detail ), null, null, float( 0.32 ) ).rgb;
	const rDetail = triplanarTexture( texture( R.albedo ), null, null, float( 0.12 ) ).rgb.mul( 1.8 );
	const detail = mix( gDetail, rDetail, steep );
	const wet = float( 1 ).sub( uWet.mul( 0.3 ) );
	const snow = smoothstep( 0.4, 0.75, normalWorld.y ).mul( uSnowCover );
	mat.colorNode = vec4( mix( vertexColor().rgb.mul( detail ).mul( wet ), vec3( 0.86, 0.88, 0.92 ), snow ), 1 );
	const height = triplanarTexture( texture( G.heightTex ), null, null, float( 0.32 ) ).r;
	mat.normalNode = bumpMap( height, float( 0.6 ) );
	mat.roughnessNode = mix( float( 0.96 ), float( 0.55 ), uWet ).sub( snow.mul( 0.2 ) );
	return mat;

}

export function barkMaterial() {

	const B = barkTextures();
	const mat = new THREE.MeshStandardNodeMaterial( { map: B.albedo, vertexColors: true, roughness: 0.92 } );
	mat.normalMap = B.normal;
	mat.normalScale = new THREE.Vector2( 1.4, 1.4 );
	sway( mat, 0.35 );
	return mat;

}

// Foliage cards: alpha tested, two sided, with a soft backlight term so
// petals glow when the sun is behind them (translucency stand-in).
export function foliageMaterial( atlas, { sun = SUN_DIR, translucency = 0.55, roughness = 0.7 } = {} ) {

	const mat = new THREE.MeshStandardNodeMaterial( {
		map: atlas, vertexColors: true, alphaTest: 0.45, side: THREE.DoubleSide, roughness
	} );
	const toSun = vec3( sun.x, sun.y, sun.z );
	const back = max( float( 0 ), normalWorld.dot( toSun ).negate() ).mul( translucency );
	mat.emissiveNode = texture( atlas, uv() ).rgb.mul( vertexColor().rgb ).mul( back ).mul( vec3( SUN_COLOR.r, SUN_COLOR.g, SUN_COLOR.b ) ).mul( uSunLight.mul( 0.6 ) );
	// mip-aware alpha: averaging thin needles / petals into the smaller mips
	// drops their alpha below the cutoff, so distant foliage thins out to bare
	// sticks. Boost alpha with the sampled mip level to keep the coverage.
	const size = atlas.image?.width ?? 512;
	const st = uv().mul( size ), dx = dFdx( st ), dy = dFdy( st );
	const lod = log2( max( dx.dot( dx ), dy.dot( dy ) ).max( 1e-6 ) ).mul( 0.5 );
	mat.opacityNode = float( 1 ).add( max( lod, float( 0 ) ).mul( 0.28 ) );
	sway( mat, 1 );
	return mat;

}

export function leatherMaterial( { color = 0xffffff } = {} ) {

	const L = leatherTextures();
	const mat = new THREE.MeshPhysicalNodeMaterial( {
		color, vertexColors: true, roughness: 0.62, metalness: 0, sheen: 0.15, sheenRoughness: 0.6,
		sheenColor: new THREE.Color( 0.3, 0.3, 0.3 ), clearcoat: 0.12, clearcoatRoughness: 0.45
	} );
	mat.normalMap = L.normal;
	mat.normalScale = new THREE.Vector2( 0.35, 0.35 );
	mat.roughnessMap = L.rough;
	return mat;

}

// Jacket fabric: a 2/2 twill weave (diagonal wale) over slubby yarn noise,
// for the driver's sleeves. Tiles along the sleeve UVs (u around, v along).
export function fabricTextures() {

	return once( 'fabric', () => {

		const W = 256, P = 8; // 32 threads per tile
		const slub = fbmField( W, 53, 32, 3 );
		const h = new Float32Array( W * W );
		for ( let y = 0; y < W; y ++ ) for ( let x = 0; x < W; x ++ ) {

			const tx = Math.floor( x / P ), ty = Math.floor( y / P );
			const fx = ( x % P ) / P, fy = ( y % P ) / P;
			// twill: the warp floats over two wefts, shifted by one each row
			const warpUp = ( ( tx + ty ) & 3 ) < 2;
			const across = warpUp ? Math.sin( fx * Math.PI ) : Math.sin( fy * Math.PI );
			h[ y * W + x ] = across * 0.75 + ( warpUp ? 0.25 : 0 ) + ( slub[ y * W + x ] - 0.5 ) * 0.5;

		}

		return { normal: normalFromHeight( h, W, 1.6 ), rough: toTexture( W, W, ( x, y ) => {

			const v = 0.72 + ( h[ y * W + x ] - 0.5 ) * 0.18;
			return [ v, v, v ];

		}, { srgb: false } ) };

	} );

}

export function fabricMaterial() {

	const F = fabricTextures();
	const mat = new THREE.MeshPhysicalNodeMaterial( {
		vertexColors: true, roughness: 1, metalness: 0, sheen: 0.35, sheenRoughness: 0.5,
		sheenColor: new THREE.Color().setRGB( 0.14, 0.15, 0.18 )
	} );
	mat.normalMap = F.normal;
	mat.normalScale = new THREE.Vector2( 0.45, 0.45 );
	mat.roughnessMap = F.rough;
	return mat;

}

// Moulded cabin trim: slush-moulded vinyl/plastic with a fine leather-like
// grain (triplanar bump: the SDF mouldings have no UVs), satin sheen.
export function mouldedTrimMaterial() {

	const L = leatherTextures();
	const mat = new THREE.MeshPhysicalNodeMaterial( { vertexColors: true, roughness: 0.68, sheen: 0.25, sheenRoughness: 0.6, sheenColor: new THREE.Color( 0.25, 0.25, 0.27 ) } );
	const grain = triplanarTexture( texture( L.rough ), null, null, float( 9 ) ).r;
	mat.normalNode = bumpMap( grain, float( 0.35 ) );
	mat.roughnessNode = float( 0.6 ).add( grain.mul( 0.15 ) );
	mat.envMapIntensity = 0.6; // the cabin is shaded by the roof
	return mat;

}

export function rockMaterial() {

	const R = rockTextures();
	const mat = new THREE.MeshStandardNodeMaterial( { roughness: 0.9, vertexColors: true } );
	mat.colorNode = vec4( triplanarTexture( texture( R.albedo ), null, null, float( 1.4 ) ).rgb.mul( vertexColor().rgb ).mul( float( 1 ).sub( uWet.mul( 0.35 ) ) ), 1 );
	mat.normalNode = bumpMap( triplanarTexture( texture( R.albedo ), null, null, float( 1.4 ) ).r, float( 1.2 ) );
	mat.roughnessNode = mix( float( 0.9 ), float( 0.35 ), uWet );
	return mat;

}

// ------------------------------------------------------------------- sky ---

// Physical (Preetham) sky with soft clouds, plus a small copy rendered into
// a PMREM cube so the same sky lights the scene and appears in reflections.
export function createPhotoSky() {

	const sky = new SkyMesh();
	sky.turbidity.value = 3.2;
	sky.rayleigh.value = 1.6;
	sky.mieCoefficient.value = 0.004;
	sky.mieDirectionalG.value = 0.78;
	sky.cloudCoverage.value = 0.42;
	sky.cloudDensity.value = 0.45;
	sky.cloudElevation.value = 0.55;
	sky.sunPosition.value.copy( SUN_DIR );
	sky.name = 'sky';
	sky.frustumCulled = false;
	return sky;

}

export function applySkyWeather( sky, w ) {

	sky.turbidity.value = 3.2 + w.overcast * 9;
	sky.rayleigh.value = 1.6 - w.overcast * 1.2;
	sky.mieCoefficient.value = 0.006 + w.overcast * 0.03;
	sky.cloudCoverage.value = 0.42 + w.overcast * 0.55;
	sky.cloudDensity.value = 0.45 + w.overcast * 0.5;

}

export function bakeEnvironment( renderer, sky ) {

	const envScene = new THREE.Scene();
	const envSky = createPhotoSky();
	for ( const k of [ 'turbidity', 'rayleigh', 'mieCoefficient', 'mieDirectionalG', 'cloudCoverage', 'cloudDensity', 'cloudElevation' ] ) envSky[ k ].value = sky[ k ].value;
	envSky.sunPosition.value.copy( sky.sunPosition.value );
	envSky.scale.setScalar( 40 );
	envScene.add( envSky );
	// a dark ground hemisphere so reflections under the horizon aren't sky
	const ground = new THREE.Mesh( new THREE.SphereGeometry( 30, 32, 16, 0, Math.PI * 2, Math.PI / 2 + 0.02, Math.PI / 2 ), new THREE.MeshBasicNodeMaterial( { color: new THREE.Color().setRGB( 0.07, 0.065, 0.06 ), side: THREE.BackSide } ) );
	envScene.add( ground );
	const pmrem = new THREE.PMREMGenerator( renderer );
	const rt = pmrem.fromScene( envScene, 0.02, 0.1, 100 );
	pmrem.dispose();
	return rt.texture;

}

// ------------------------------------------------------------------ post ---

// Scene pass with an MRT (normals, metal/rough, velocity) feeding GTAO,
// screen-space reflections, bloom and temporal AA. Tone mapping + sRGB are
// applied by the pipeline's output transform.
export function buildPhotoPipeline( renderer, scene, camera, { uBloom } ) {

	// no MSAA on the G-buffer pass: TRAA anti-aliases (4x MSAA on four
	// attachments cost more than the whole rest of the post stack)
	const scenePass = pass( scene, camera, { samples: 0 } );
	scenePass.setMRT( mrt( {
		output,
		normal: packNormalToRGB( normalView ),
		metalrough: vec2( metalness, roughness ),
		velocity
	} ) );
	const color = scenePass.getTextureNode( 'output' );
	const depth = scenePass.getTextureNode( 'depth' );
	const nrmTex = scenePass.getTextureNode( 'normal' );
	const mr = scenePass.getTextureNode( 'metalrough' );
	const vel = scenePass.getTextureNode( 'velocity' );
	nrmTex.value.type = THREE.UnsignedByteType;
	mr.value.type = THREE.UnsignedByteType;
	const sceneNormal = sample( ( c ) => unpackRGBToNormal( nrmTex.sample( c ) ) );

	// ?noao ?nobloom ?notaa isolate passes when tuning; ?ssr turns on screen-
	// space reflections (off by default: they produced black holes on glossy
	// paint; the sky light already gives clean reflections)
	const dbg = new URLSearchParams( location.search );
	const pipeOut = {};
	let out = color;
	if ( dbg.has( 'ssr' ) ) {

		const ssrPass = ssr( color, depth, sceneNormal, {
			metalnessNode: mr.r, roughnessNode: mr.g, reflectNonMetals: true, camera
		} );
		ssrPass.resolutionScale = 0.5;
		ssrPass.maxDistance.value = 60;
		ssrPass.thickness.value = 0.08;
		// only glossy pixels (wet asphalt, puddles, chrome, clear coat) take
		// screen-space reflections; rough ones keep the sky light alone
		const gloss = smoothstep( 0.42, 0.12, mr.g );
		out = mix( color, blendColor( color, ssrPass ), gloss );

	}

	if ( ! dbg.has( 'noao' ) ) {

		const aoPass = ao( depth, sceneNormal, camera );
		aoPass.resolutionScale = 0.5;
		aoPass.radius.value = 0.6;
		aoPass.distanceExponent.value = 1.4;
		aoPass.thickness.value = 1.2;
		out = vec4( out.rgb.mul( mix( float( 1 ), aoPass.getTextureNode().x, 0.85 ) ), float( 1 ) );

	}

	if ( ! dbg.has( 'nobloom' ) ) {

		// only genuinely hot pixels (lamps, sun glints) bloom
		const b = bloom( out, 0.35, 0.5, 2.2 );
		b.strength = uBloom;
		pipeOut.bloom = b;
		out = out.add( b );

	}

	const aa = dbg.has( 'notaa' ) ? out : traa( out, depth, vel, camera );
	const pipe = new THREE.RenderPipeline( renderer, aa );
	pipe.userData = { bloom: pipeOut.bloom, scenePass };
	pipe.outputColorTransform = true;
	return pipe;

}
