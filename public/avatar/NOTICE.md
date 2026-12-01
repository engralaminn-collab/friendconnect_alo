# Jara avatar assets

## facecap.glb

Human head scan with 52 ARKit-style blendshapes (`jawOpen`, `eyeBlink_L/R`,
`mouthSmile_L/R`, `browDown_L/R`, …). Distributed with the three.js repository
in `examples/models/gltf/facecap.glb` (the reference morph-target demo,
`examples/webgl_morphtargets_face.html`, which credits "model by
[Face Cap](https://www.bannaflak.com/face-cap)"). The three.js repository is
MIT-licensed; this asset is included here for the same purpose. Binary is
unmodified from the three.js source tree.

If redistribution of this specific asset is undesirable in a deployment, the
renderer accepts a substitute: any ARKit-blendshape-compatible human `.glb`
served from the app origin works by setting `NEXT_PUBLIC_JARA_AVATAR_GLB_URL`
at build time (see `src/components/jara/JaraHumanAvatar.tsx`). No code change
is required.

## basis_transcoder.js / basis_transcoder.wasm / Basis README

From [BinomialLLC/basis_universal](https://github.com/BinomialLLC/basis_universal)
(Apache License 2.0), copied unmodified from `three/examples/jsm/libs/basis/`.
Required by `KTX2Loader` to transcode the facecap asset's KTX2 (Basis Universal)
base-color texture at runtime. The app serves them same-origin from `/avatar/`.
