import { EventEmitter } from 'node:events';

// Event bus for Writers-Room async side effects that need to reach the client
// after the originating HTTP request has returned:
//
//   'scene-image'      → { workId, analysisId, sceneId, image }
//   'film-development' → { workId, artifactId }  (a Film Development library changed)
//   'film-title'       → { workId, runs }  (the designed titles in progress, services/writersRoom/filmTitle/designs.js)
//   'work-changed'     → { workId, draftId, part, origin? }  (a work's saved state changed; part is
//                        body | soundtrack | finishing | previz | meta | spend | analysis | ingredients, or all for the
//                        text and its settings together; origin is the socket id of the tab whose own save this was)
//
// emitted by `writersRoomSceneImageHook` once an async (local/Codex) storyboard
// render has been durably filed onto the analysis snapshot. socket.js bridges
// it to `writers-room:scene-image` on Socket.IO so the storyboard boards update
// reactively without a refetch — the durable, hook-driven replacement for the
// client's old generate-then-attach round-trip (#1363).
export const writersRoomEvents = new EventEmitter();
