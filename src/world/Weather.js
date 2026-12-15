import * as THREE from 'three/webgpu';
import {
	uniform, attribute, vec3, vec4, float, mod, positionLocal, smoothstep, uv
} from 'three/tsl';
import { uTime, uWind } from '../render/toon.js';
import { STYLE } from '../render/style.js';
import * as PR from '../render/photoreal.js';
import { FOG_COLOR } from '../render/sky.js';
import { LAYER_NO_MIRROR } from '../fx/Petals.js';

// Weather presets. Each one drives every system that should feel it:
//   wind     tree sway (uWind), petal drift speed, wind audio
//   rain     GPU rain streaks blown by the wind, rain audio
//   wet      darker, glossier asphalt / terrain / paint (photoreal shaders)
//   puddles  standing water on the asphalt (photoreal road shader)
//   overcast cloud cover: physical sky, image-based light, dimmer sun
//   fog      haze density multiplier
//   grip     tyre grip multiplier (player and AI)
//   petals   falling-petal density multiplier
//   thunder  lightning flashes + delayed thunder
export const WEATHERS = {
	clear: { label: 'Clear', overcast: 0, wind: 1, rain: 0, wet: 0, puddles: 0, fog: 1, grip: 1, sun: 1, petals: 1 },
	windy: { label: 'Windy', overcast: 0.3, wind: 3.2, rain: 0, wet: 0, puddles: 0, fog: 1.15, grip: 1, sun: 0.85, petals: 2.4 },
	rain: { label: 'Rain', overcast: 0.8, wind: 1.6, rain: 0.6, wet: 1, puddles: 0.75, fog: 1.9, grip: 0.8, sun: 0.28, petals: 0.6 },
	storm: { label: 'Storm', overcast: 1, wind: 3.8, rain: 1, wet: 1, puddles: 1, fog: 2.6, grip: 0.72, sun: 0.14, petals: 1.4, thunder: true },
	fog: { label: 'Mountain fog', overcast: 0.65, wind: 0.5, rain: 0, wet: 0.35, puddles: 0, fog: 5.5, grip: 0.95, sun: 0.35, petals: 0.5 }
};
export const WEATHER_IDS = Object.keys( WEATHERS );

export function resolveWeather( choice ) {

	if ( WEATHERS[ choice ] ) return choice;
	return WEATHER_IDS[ Math.floor( Math.random() * WEATHER_IDS.length ) ]; // 'random'

}

export class Weather {

	constructor( scene ) {

		this.scene = scene;
		this.id = 'clear';
		this.w = WEATHERS.clear;
		this.flash = 0;
		this.thunderIn = 10;
		this.uRain = uniform( 0 );
		this.uCenter = uniform( new THREE.Vector3() );
		this.uRight = uniform( new THREE.Vector3( 1, 0, 0 ) );
		this.uWindVec = uniform( new THREE.Vector3( 2, 0, 1 ) );
		this.rain = this._buildRain( 9000 );
		scene.add( this.rain );

	}

	// Instanced streaks in a box that wraps around the camera (zero CPU per
	// drop); each streak leans with the wind and faces the camera sideways.
	_buildRain( count ) {

		const quad = new THREE.PlaneGeometry( 1, 1 ).translate( 0, 0.5, 0 );
		const geo = new THREE.InstancedBufferGeometry();
		geo.index = quad.index;
		geo.setAttribute( 'position', quad.attributes.position );
		geo.setAttribute( 'uv', quad.attributes.uv );
		const seeds = new Float32Array( count * 4 );
		for ( let i = 0; i < seeds.length; i ++ ) seeds[ i ] = Math.random();
		geo.setAttribute( 'seed', new THREE.InstancedBufferAttribute( seeds, 4 ) );
		geo.instanceCount = count;
		const seed = attribute( 'seed', 'vec4' );
		const S = vec3( 46, 26, 46 );
		const fall = seed.w.mul( 4 ).add( 9 ); // 9-13 m/s
		let p = seed.xyz.mul( S ).add( this.uWindVec.mul( uTime ) ).add( vec3( 0, fall.mul( uTime ).negate(), 0 ) );
		p = mod( p.sub( this.uCenter ).add( S.mul( 0.5 ) ), S ).sub( S.mul( 0.5 ) ).add( this.uCenter );
		const len = fall.mul( 0.055 ); // motion-blurred streak length
		const lean = this.uWindVec.div( fall ); // streak axis follows the relative wind
		const axis = vec3( lean.x.negate(), 1, lean.z.negate() ).normalize();
		const local = this.uRight.mul( positionLocal.x.mul( 0.016 ) ).add( axis.mul( positionLocal.y.mul( len ) ) );
		const mat = new THREE.MeshBasicNodeMaterial( { transparent: true, depthWrite: false } );
		mat.positionNode = p.add( local );
		const edge = smoothstep( 0, 0.5, uv().x ).mul( smoothstep( 1, 0.5, uv().x ) );
		const tip = smoothstep( 0, 0.3, uv().y ).mul( smoothstep( 1, 0.6, uv().y ) );
		const tone = STYLE.photoreal ? vec3( 0.55, 0.6, 0.66 ) : vec3( 0.75, 0.82, 1.0 );
		mat.colorNode = vec4( tone, edge.mul( tip ).mul( this.uRain ).mul( seed.y.mul( 0.35 ).add( 0.35 ) ) );
		mat.fog = true;
		const mesh = new THREE.Mesh( geo, mat );
		mesh.frustumCulled = false;
		mesh.visible = false;
		mesh.name = 'rain';
		mesh.renderOrder = 8;
		mesh.layers.set( LAYER_NO_MIRROR );
		return mesh;

	}

	/**
	 * Apply a weather preset. ctx: { world, renderer, petals, cars, ambience, presenting }
	 */
	apply( id, ctx ) {

		this.id = WEATHERS[ id ] ? id : 'clear';
		const w = this.w = WEATHERS[ this.id ];
		const { world } = ctx;
		uWind.value = w.wind;
		this.uWindVec.value.set( 1.6, 0, 0.9 ).multiplyScalar( w.wind * 0.9 );
		if ( ctx.petals ) {

			ctx.petals.uWind.value.set( 0.9, 0, 0.5 ).multiplyScalar( 0.6 + w.wind * 0.45 );
			// the full petal budget is the windy "petal storm"; calmer weather shows less
			if ( ! ctx.presenting ) ctx.petals.setVisibleCount( Math.round( ctx.petals.count * Math.min( 1, 0.35 + w.petals * 0.27 ) ) );

		}

		this.rain.visible = w.rain > 0;
		this.uRain.value = w.rain;
		PR.uWet.value = w.wet;
		PR.uSunLight.value = w.sun; // backlit petal / leaf glow follows the real sun
		ctx.rs?.setBloomWeather( w.overcast );
		PR.uPuddles.value = w.puddles;
		for ( const c of ctx.cars ?? [] ) c.physics.surfaceGrip = w.grip;
		// light and haze
		const fog = this.scene.fog;
		if ( fog && world.baseFog != null ) {

			fog.density = world.baseFog * w.fog;
			const base = STYLE.photoreal ? PR.HAZE_COLOR : FOG_COLOR;
			const grey = STYLE.photoreal ? new THREE.Color().setRGB( 0.3, 0.31, 0.33 ) : new THREE.Color( 0x56546a );
			fog.color.copy( base ).lerp( grey, w.overcast );
			if ( this.scene.background?.isColor ) this.scene.background.copy( fog.color );

		}

		if ( world.moon ) {

			world.baseSun ??= world.moon.intensity;
			world.moon.intensity = world.baseSun * w.sun;

		}

		if ( world.hemi ) {

			world.baseHemi ??= world.hemi.intensity;
			world.hemi.intensity = world.baseHemi * ( 1 - w.overcast * 0.35 );

		}

		if ( STYLE.photoreal && world.sky?.isSkyMesh ) {

			PR.applySkyWeather( world.sky, w );
			if ( ctx.renderer ) this.scene.environment = PR.bakeEnvironment( ctx.renderer, world.sky );
			this.scene.environmentIntensity = 1 - w.overcast * 0.35;
			this.baseEnv = this.scene.environmentIntensity;

		}

		ctx.ambience?.setWeather?.( w );
		this.thunderIn = 6 + Math.random() * 8;

	}

	update( dt, camPos, camera, audio, world ) {

		if ( this.rain.visible ) {

			this.uCenter.value.copy( camPos );
			// streaks face the camera sideways
			if ( camera ) {

				const r = this.uRight.value.set( 1, 0, 0 ).applyQuaternion( camera.getWorldQuaternion( _q ) );
				r.y = 0;
				if ( r.lengthSq() < 1e-4 ) r.set( 1, 0, 0 );
				r.normalize();

			}

		}

		if ( ! this.w.thunder ) return;
		// lightning: a double flash of sky light, thunder 1-3 s later
		this.thunderIn -= dt;
		if ( this.thunderIn <= 0 ) {

			this.thunderIn = 9 + Math.random() * 16;
			this.flash = 1;
			const delay = 1 + Math.random() * 2;
			if ( audio?.ready ) setTimeout( () => {

				audio.noiseBurst( { dur: 2.8, freq: 90, q: 0.7, gain: 0.55, type: 'lowpass' } );
				audio.noiseBurst( { dur: 1.2, freq: 260, q: 0.8, gain: 0.25, type: 'lowpass' } );

			}, delay * 1000 );

		}

		if ( this.flash > 0 ) {

			this.flash = Math.max( 0, this.flash - dt * 4 );
			const f = this.flash > 0.6 || ( this.flash > 0.2 && this.flash < 0.35 ) ? 1 : 0;
			if ( world?.moon ) world.moon.intensity = ( world.baseSun ?? 1 ) * this.w.sun + f * 2.5;
			if ( this.baseEnv != null ) this.scene.environmentIntensity = this.baseEnv + f * 1.6;

		}

	}

}

const _q = new THREE.Quaternion();
