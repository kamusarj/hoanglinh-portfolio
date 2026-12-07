import { createRoomHandler } from '../server/room-api.mjs';

const handle = createRoomHandler();
export default { fetch: handle };
