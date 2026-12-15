import * as THREE from 'three/webgpu';
import { Track } from './Track.js';
import { TerrainField } from './TerrainField.js';
import { Terrain } from './Terrain.js';
import { classifySides, buildRoad, buildLampPools } from './TrackMesh.js';
import { buildLocations, defineLots } from './Locations.js';
import { buildLightShafts } from './LightShafts.js';
import { createRoadAtlas, createGlowTexture } from '../render/textures.js';
import { toonMaterial, uMoonDir } from '../render/toon.js';
import { createSky, FOG_COLOR } from '../render/sky.js';
import { STYLE } from '../render/style.js';
import * as PR from '../render/photoreal.js';
import { ATLAS } from '../render/textures.js';
import { buildScatter } from './Scatter.js';
import { MAPS } from './maps.js';
import { settings } from '../core/settings.js';

// Owns the static environment: the pass, terrain, foliage, sky, moonlight.
export class World {

	constructor( scene, quality ) {

		this.scene = scene;
		this.quality = quality;
		this.root = new THREE.Group();
		this.root.name = 'world';
		scene.add( this.root );

	}

	async build( onProgress = () => {} ) {

		const q = this.quality;
		onProgress( 0.02, 'Surveying the pass' );
		// course: chosen in the garage, applied on load
		const mapId = new URLSearchParams( location.search ).get( 'map' ) || settings.map;
		this.mapId = MAPS[ mapId ] ? mapId : 'sakura';
		this.map = MAPS[ this.mapId ];
		this.track = new Track( this.map.layout() );
		this.lots = defineLots( this.track );
		this.field = new TerrainField( this.track );
		await tick();

		onProgress( 0.08, 'Paving the road' );
		this.atlas = createRoadAtlas();
		if ( STYLE.photoreal ) {

			this.roadMaterial = PR.roadMaterial( this.atlas, ATLAS );
			this.terrainMaterial = PR.terrainMaterial();

		} else {

			this.roadMaterial = toonMaterial( { map: this.atlas, vertexColors: true, glowAttr: 'glow', rim: 0.08, side: THREE.DoubleSide } );
			this.terrainMaterial = toonMaterial( { vertexColors: true, sway: true, rim: 0.3 } );

		}
		this.sides = classifySides( this.track, this.field );
		const { group: road, lamps } = buildRoad( this.track, this.sides, this.roadMaterial, { field: this.field, petalDensity: Math.min( 1, q.petals / 2400 ) } );
		this.road = road;
		this.lamps = lamps;
		this.root.add( road );
		await tick();

		onProgress( 0.15, 'Growing cherry blossoms' );
		this.terrain = new Terrain( this.track, this.field, this.terrainMaterial, { ...q, theme: this.map.theme }, ( p ) => onProgress( 0.15 + p * 0.6, 'Growing cherry blossoms' ) );
		this.root.add( await this.terrain.build() );

		onProgress( 0.78, 'Lighting the lanterns' );
		this.lampPools = buildLampPools( lamps, createGlowTexture( 'rgba(255,190,120,1)' ) );
		this.root.add( this.lampPools );
		this.locations = buildLocations( this.track, this.field, this.roadMaterial, q );
		this.root.add( this.locations.group );
		if ( q.lightShafts ) this.root.add( buildLightShafts( this.track, lamps, this.field ) );
		if ( STYLE.photoreal ) this.root.add( buildScatter( this.track, this.field, this.sides ) );

		this.sky = STYLE.photoreal ? PR.createPhotoSky() : createSky();
		this.scene.add( this.sky );
		this.scene.userData.sky = this.sky;

		// Moonlight: the only directional light. CSM is attached by the renderer
		// setup on the High preset; Quest/Low skip directional shadows.
		this.moon = new THREE.DirectionalLight( 0xd2ccff, q.toon === 'unlit' ? 0 : 1.7 );
		this.moon.position.copy( uMoonDir.value ).multiplyScalar( 400 );
		if ( STYLE.photoreal ) {

			// golden-hour sun; the sky's image-based light supplies the fill
			this.moon.color.copy( PR.SUN_COLOR );
			this.moon.intensity = 3.2;
			this.moon.position.copy( PR.SUN_DIR ).multiplyScalar( 400 );

		}
		this.moon.target.position.set( 0, 0, 0 );
		this.scene.add( this.moon, this.moon.target );
		if ( q.toon !== 'unlit' && ! STYLE.photoreal ) {

			// twilight sky fill from above, dusky bounce from below
			this.hemi = new THREE.HemisphereLight( 0x9a88e0, 0x3a2a48, 1.25 );
			this.scene.add( this.hemi );

		}

		if ( STYLE.photoreal ) {

			// aerial perspective: distant ridges fade into warm haze
			this.scene.fog = new THREE.FogExp2( PR.HAZE_COLOR.getHex(), 0.0011 );
			this.scene.background = PR.HAZE_COLOR.clone();

		} else {

			this.scene.fog = new THREE.FogExp2( FOG_COLOR.getHex(), 0.0021 * q.fogDensity );
			this.scene.background = FOG_COLOR.clone();

		}
		this.baseFog = this.scene.fog.density; // weather and VR adjust from here
		onProgress( 0.85, 'World ready' );

	}

	update( dt, cameraWorldPos, far ) {

		this.sky.position.copy( cameraWorldPos );
		this.sky.scale.setScalar( far * 0.92 );

	}

}

const tick = () => new Promise( ( r ) => setTimeout( r, 0 ) );
