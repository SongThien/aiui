/* Media facade — the media pipeline lives in three modules now:
     media-image.js   vision sizing (fitImage and friends)
     media-store.js   the browser store (IndexedDB + localStorage fallback)
     media-view.js    the model-readable reference and the DOM/link side
   Everything still imports './media.js', which re-exports the whole surface,
   so callers and tests keep working unchanged. */

export {
  VISION_MAX_EDGE,
  fitImage,
  inlinable,
} from './media-image.js';

export {
  MEDIA_SCHEME,
  MEDIA_LIMITS,
  kindOf,
  fmtBytes,
  mediaPut,
  mediaPutAll,
  mediaList,
  mediaKind,
  mediaGet,
  mediaDelete,
  mediaDeleteChat,
  mediaDeleteAll,
  mediaRef,
  mediaUri,
  mediaId,
  visionInlineBytes,
  blobFromDataUrl,
  mediaUrl,
} from './media-store.js';

export {
  KIND_ICON,
  mediaLine,
  resolveB64,
  resolveB64Args,
  mediaIcon,
  mediaLinks,
  mediaOpen,
  resolveMediaRefs,
} from './media-view.js';

import { dataBytes } from './media-image.js';
export { dataBytes };
