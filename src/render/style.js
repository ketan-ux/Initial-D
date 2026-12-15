import { settings } from '../core/settings.js';

// Art style, fixed for the session (materials are built once at load, so a
// change in Settings reloads the page).
//   'anime'     cel-shaded toon ramps + ink outlines (display-referred)
//   'photoreal' physically based materials, physical sky + image-based
//               lighting, cascaded sun shadows, tone mapping, AO, screen-
//               space reflections, bloom and temporal anti-aliasing
// 'auto' picks photoreal on the High / desktop preset, anime elsewhere.
export const STYLE = { photoreal: false };

export function resolveStyle( quality, params ) {

	const s = params?.get( 'style' ) || settings.artStyle || 'auto';
	STYLE.photoreal = s === 'photoreal' || ( s === 'auto' && quality.key === 'high' );
	if ( STYLE.photoreal ) {

		// photoreal needs real lighting, shadows and the post stack whatever the preset
		quality.toon = 'full';
		quality.outlines = false;
		quality.shadows = 'csm';
		quality.shadowMapSize = Math.max( quality.shadowMapSize || 0, 2048 );
		quality.headlightSpots = Math.max( quality.headlightSpots, 2 );
		quality.post = true;
		quality.bloom = true;
		quality.chromatic = false;
		quality.lightShafts = false;
		quality.terrainDetail = Math.max( quality.terrainDetail, 1.25 );
		quality.mirrors = true;
		quality.mirrorSize = Math.min( Math.max( quality.mirrorSize, 384 ), 512 );
		quality.mirrorRate = Math.max( quality.mirrorRate || 1, 3 );
		// performance budget (a laptop RTX 4050 should hold 60 fps at 1080p):
		// temporal AA replaces MSAA (MSAA on the 4-target G-buffer pass was the
		// single biggest fill cost), render at 1x CSS pixels (TRAA resolves the
		// edges; dynamic resolution scales the scene pass, never the canvas),
		// fewer petals (lit, shadowed sprites)
		quality.antialias = false;
		quality.pixelRatioCap = Math.min( quality.pixelRatioCap, 1 );
		quality.petals = Math.min( quality.petals, 2500 );

	}

	return STYLE.photoreal;

}
