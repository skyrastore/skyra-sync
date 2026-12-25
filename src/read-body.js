// Batas ukuran body: tanpa ini, satu POST raksasa (tanpa kunci pun) bisa menghabiskan memori VPS.
export const MAX_REQUEST_BYTES = 1024 * 1024;

export function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_REQUEST_BYTES) {
        reject(Object.assign(new Error("request body too large"), { code: 413 }));
        req.destroy?.();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}
