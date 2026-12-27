import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  commentChanges,
  downloadChunkRpc,
  downloadInfoRpc,
  loadCommentsRpc,
  userImagesRpc,
  userImageLookupsRpc,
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
import { imageResponse, localImageWire, openFileWire } from "./server/image-wire";
import { mediaInfoRpc, mediaSegmentRpc } from "./shared/media";
import { clearMediaIndices, mediaInfo, mediaSegment } from "./server/media";
import { userImages, userImageService } from "./server/user-images";
import { listFolderRpc } from "./shared/folders";
import { listFolder } from "./server/folders";
import { historyPageRpc, historyUpdates } from "./shared/history";
import { historyPage, publishHistory } from "./server/history";

export default function contribute(server: PluginServerContext) {
  server.handle(loadCommentsRpc, loadComments);
  server.handle(saveCommentsRpc, saveComments);
  server.handle(saveCommentDeltaRpc, saveCommentDelta);
  server.handle(commentChanges, subscribeComments);
  server.handle(syncCommentsRpc, syncComments);
  server.handle(historyPageRpc, historyPage);
  server.handle(historyUpdates, publishHistory);
  server.handle(userImagesRpc, userImages);
  server.handle(userImageLookupsRpc, ({ agentId, messages }, context) =>
    Promise.all(messages.map(message => userImages({ agentId, ...message }, context))));
  server.handle(listFolderRpc, listFolder);
  server.handle(downloadInfoRpc, async input => {
    await userImageService.preparePath(input.path);
    return downloadInfo(input);
  });
  server.handle(downloadChunkRpc, downloadChunk);
  server.handle(mediaInfoRpc, mediaInfo);
  server.handle(mediaSegmentRpc, mediaSegment);
  server.handle(localImageWire, async input => {
    await userImageService.preparePath(input.path);
    return imageResponse(await localImagePreview(input), input.binaryImage);
  });
  server.handle(openFileWire, async input => {
    await userImageService.preparePath(input.path);
    return imageResponse(await openLocalFile(input), input.mode === "image" && input.binaryImage);
  });
  return async () => {
    clearMediaIndices();
    imagePreviewService.dispose();
    await Promise.all([disposeComments(), userImageService.dispose()]);
  };
}
