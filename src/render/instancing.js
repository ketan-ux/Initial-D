import * as THREE from 'three/webgpu';
import { Fn, attribute, mat4, vec4, positionLocal, normalLocal, transformNormal, materialColor } from 'three/tsl';

// Static instancing without THREE.InstancedMesh.
//
// The node renderer keys every InstancedMesh's shader build by the mesh's own
// uuid (its instance buffers are baked into the graph), so a course with ~450
// tree and rock batches ran ~450 full material builds, plus their shadow
// variants, each a 15-50 ms hitch the first time a chunk came into view.
// Here the per-instance matrix and tint are ordinary instanced vertex
// attributes of an InstancedBufferGeometry on a plain Mesh: every batch that
// uses a material shares one build and one program.

const iMatrix = mat4( attribute( 'iM0', 'vec4' ), attribute( 'iM1', 'vec4' ), attribute( 'iM2', 'vec4' ), attribute( 'iM3', 'vec4' ) );

// Make `mat` read instance transforms from the geometry. Any positionNode
// already on it (wind sway) is written against positionLocal and keeps
// working on the instanced position. The transform lives in positionNode so
// the shadow pass (which borrows positionNode) places the instances too.
export function attributeInstancing( mat ) {

	const own = mat.positionNode;
	mat.positionNode = Fn( () => {

		positionLocal.assign( iMatrix.mul( vec4( positionLocal, 1 ) ).xyz );
		return own ?? positionLocal;

	} )();
	const setupPosition = mat.setupPosition;
	mat.setupPosition = function ( builder ) {

		normalLocal.assign( transformNormal( normalLocal, iMatrix ) );
		return setupPosition.call( this, builder );

	};

	mat.colorNode = ( mat.colorNode ? vec4( mat.colorNode ) : materialColor ).mul( vec4( attribute( 'iCol', 'vec3' ), 1 ) );
	return mat;

}

const _s = new THREE.Sphere(), _v = new THREE.Vector3();

// Geometry drawing `template` once per matrix (with a per-instance tint). The
// template's attributes are shared, not copied. instanceCount can be lowered
// later to thin the batch (instances draw in order).
export function instancedGeometry( template, matrices, colors ) {

	const n = matrices.length;
	const g = new THREE.InstancedBufferGeometry();
	g.index = template.index;
	for ( const k in template.attributes ) g.setAttribute( k, template.attributes[ k ] );
	const m = new Float32Array( n * 16 ), c = new Float32Array( n * 3 );
	for ( let i = 0; i < n; i ++ ) {

		matrices[ i ].toArray( m, i * 16 );
		colors[ i ].toArray( c, i * 3 );

	}

	const ib = new THREE.InstancedInterleavedBuffer( m, 16, 1 );
	for ( let k = 0; k < 4; k ++ ) g.setAttribute( 'iM' + k, new THREE.InterleavedBufferAttribute( ib, 4, k * 4 ) );
	g.setAttribute( 'iCol', new THREE.InstancedBufferAttribute( c, 3 ) );
	g.instanceCount = n;
	// bounds of every placed copy (the default would only see the template)
	if ( ! template.boundingSphere ) template.computeBoundingSphere();
	const box = new THREE.Box3();
	for ( const mm of matrices ) {

		_s.copy( template.boundingSphere ).applyMatrix4( mm );
		box.expandByPoint( _v.copy( _s.center ).addScalar( _s.radius ) );
		box.expandByPoint( _v.copy( _s.center ).addScalar( - _s.radius ) );

	}

	g.boundingBox = box;
	g.boundingSphere = box.getBoundingSphere( new THREE.Sphere() );
	return g;

}
