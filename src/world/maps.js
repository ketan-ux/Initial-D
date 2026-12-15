import { LAYOUT } from './trackData.js';
import { mulberry32 } from '../core/math.js';

// Course generator. A layout is driving instructions (straights and arcs with
// a grade). The overall heading is kept inside a cone so the road wanders but
// never folds back across itself; corners alternate like a real mountain
// road; styles set the rhythm. Corners are tagged for the spotters and HUD.
export function generateLayout( { seed, length, style } ) {

	const S = {
		technical: { straight: [ 50, 170 ], radius: [ 22, 95 ], angle: [ 35, 120 ], hairpin: 0.2, ladder: true, grade: [ - 0.085, - 0.045 ], cone: 75 },
		flowing: { straight: [ 140, 460 ], radius: [ 110, 460 ], angle: [ 14, 70 ], hairpin: 0.025, ladder: false, grade: [ - 0.045, 0.025 ], cone: 65 }
	}[ style ];
	const r = mulberry32( seed );
	const rr = ( [ a, b ] ) => a + ( b - a ) * r();
	const L = [ { straight: 140, grade: - 0.01, tag: 'summit' } ];
	let total = 140, heading = 0, side = r() < 0.5 ? 1 : - 1;
	let hairpins = 0, finalTagged = false;
	const turn = ( angle ) => {

		// flip the corner direction if it would leave the heading cone
		if ( Math.abs( heading + angle ) > S.cone ) angle = - angle;
		heading += angle;
		return angle;

	};

	while ( total < length - 600 ) {

		const grade = rr( S.grade );
		if ( r() < 0.45 ) {

			const len = Math.round( rr( S.straight ) );
			L.push( { straight: len, grade } );
			total += len;

		}

		const frac = total / length;
		if ( S.ladder && ! finalTagged && frac > 0.68 ) {

			// switchback ladder down the slope face
			finalTagged = true;
			const n = 3 + Math.floor( r() * 3 );
			let dir = r() < 0.5 ? 1 : - 1;
			for ( let k = 0; k < n; k ++ ) {

				L.push( { arc: 18, angle: dir * ( 168 + r() * 8 ), grade: - 0.05, tag: k === 0 ? 'fiveHairpins' : undefined } );
				L.push( { straight: 60 + Math.round( r() * 30 ), grade: - 0.09 } );
				dir = - dir;
				total += 18 * Math.PI + 75;

			}

			L.push( { straight: 90, grade: - 0.07, tag: 'finalSection' } );
			total += 90;
			continue;

		}

		if ( r() < S.hairpin ) {

			const angle = side * ( 160 + r() * 16 );
			L.push( { arc: 19 + r() * 5, angle, grade: - 0.05, tag: hairpins === 0 ? 'hairpin1' : hairpins === 2 ? 'hairpin2' : undefined } );
			heading += angle; // hairpins reverse direction on purpose: the cone is about the net heading
			heading = Math.max( - S.cone, Math.min( S.cone, heading ) );
			hairpins ++;
			total += 21 * Math.PI;
			side = - side;
			continue;

		}

		const radius = rr( S.radius );
		const angle = turn( side * rr( S.angle ) );
		L.push( { arc: Math.round( radius ), angle: Math.round( angle ), grade } );
		total += radius * Math.abs( angle ) * Math.PI / 180;
		// mostly alternate, sometimes a double-apex in the same direction
		if ( r() < 0.75 ) side = - side;
		if ( ! finalTagged && frac > 0.82 ) {

			L[ L.length - 1 ].tag = 'finalSection';
			finalTagged = true;

		}

	}

	L.push( { arc: 160, angle: heading > 0 ? - 24 : 24, grade: - 0.05 } );
	L.push( { straight: 200, grade: - 0.03, tag: 'finish' } );
	L.push( { straight: 170, grade: - 0.005, tag: 'cooldown' } );
	return L;

}

// theme: tree mix and density, ground palette bias, haze
export const MAPS = {
	sakura: {
		name: 'Sakura Pass', blurb: 'The original downhill: sakura tunnels, the carousel and the five hairpins.',
		layout: () => LAYOUT, theme: { sakura: 1, cedar: 1, density: 1 }
	},
	cedar: {
		name: 'Kurogane Cedar Forest', blurb: 'Tight, technical descent through towering sugi cedars, with a hairpin ladder near the bottom.',
		layout: () => generateLayout( { seed: 8, length: 4300, style: 'technical' } ), theme: { sakura: 0.2, cedar: 3.0, density: 1.1, cedarNear: true }
	},
	ridge: {
		name: 'Ridgeline Cruise', blurb: 'Seven and a half kilometres of flowing ridge road and open views. Pick Cruise for an endless drive.',
		layout: () => generateLayout( { seed: 33, length: 7200, style: 'flowing' } ), theme: { sakura: 0.55, cedar: 0.9, density: 0.6 }
	}
};
export const MAP_IDS = Object.keys( MAPS );
