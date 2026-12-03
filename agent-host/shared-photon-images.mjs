// Shared Photon Worker image pre-compression lifecycle for BeefTV agent-host.
import { createPhotonImageManager } from './extensions/pi-creative-media/fit-images.mjs';

const sharedPhotonManager = createPhotonImageManager({ idleMs: 30_000 });

export function getSharedPhotonImages() {
  return sharedPhotonManager.getProcessor();
}

export function createSharedFitImagesExtension() {
  return sharedPhotonManager.createExtension();
}

export function closeSharedPhotonImages() {
  return sharedPhotonManager.close();
}
