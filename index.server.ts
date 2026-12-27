import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  commentChanges,
  downloadChunkRpc,
  downloadInfoRpc,
  loadCommentsRpc,
  localImagePreviewRpc,
  openLocalFileRpc,
  userImagesRpc,
  saveCommentsRpc,
  saveCommentDeltaRpc,
  syncCommentsRpc,
} from "./shared/review";
import {
  disposeComments,
  downloadChunk,
  downloadInfo,
  loadComments,
  localImagePreview,
  openLocalFile,
  saveComments,
  saveCommentDelta,
  subscribeComments,
  syncComments,
} from "./server/review";
import { imagePreviewService } from "./server/image-preview";
import { mediaInfoRpc, mediaSegmentRpc } from "./shared/media";
import { clearMediaIndices, mediaInfo, mediaSegment } from "./server/media";
import { userImages, userImageService } from "./server/user-images";
import { listFolderRpc } from "./shared/folders";
import { listFolder } from "./server/folders";

export default function contribute(server: PluginServerContext) {
  server.handle(loadCommentsRpc, loadComments);
  server.handle(saveCommentsRpc, saveComments);
  server.handle(saveCommentDeltaRpc, saveCommentDelta);
  server.handle(commentChanges, subscribeComments);
  server.handle(syncCommentsRpc, syncComments);
  server.handle(userImagesRpc, userImages);
  server.handle(listFolderRpc, listFolder);
  server.handle(downloadInfoRpc, async input => {
    await userImageService.preparePath(input.path);
    return downloadInfo(input);
  });
  server.handle(downloadChunkRpc, downloadChunk);
  server.handle(mediaInfoRpc, mediaInfo);
  server.handle(mediaSegmentRpc, mediaSegment);
  server.handle(localImagePreviewRpc, async input => { await userImageService.preparePath(input.path); return localImagePreview(input); });
  server.handle(openLocalFileRpc, async input => { await userImageService.preparePath(input.path); return openLocalFile(input); });
  return async () => {
    clearMediaIndices();
    imagePreviewService.dispose();
    await Promise.all([disposeComments(), userImageService.dispose()]);
  };
}
