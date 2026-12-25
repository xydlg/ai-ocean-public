import {createConnection} from 'node:net';

export const maxLiveRoomReplyBytes = 1024 * 1024;

// Only the Ubuntu collector can open these per-company Unix sockets.
export async function readLiveRoomSocket(company, request, signal, sizeError) {
  const socket = createConnection({path: `/run/ai-ocean-live-room-${company}.sock`, signal});
  try {
    socket.end(JSON.stringify(request) + '\n');
    const chunks = [];
    let size = 0;
    for await (const chunk of socket) {
      size += chunk.length;
      if (size > maxLiveRoomReplyBytes) throw new Error(sizeError);
      chunks.push(chunk);
    }
    return JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(Buffer.concat(chunks, size)));
  } finally { socket.destroy(); }
}
