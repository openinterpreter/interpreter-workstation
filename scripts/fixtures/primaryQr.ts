import { PNG } from 'pngjs';
import QRCode from 'qrcode';

// Sample actual PNG pixels, not the companion clipboard string. Fixed synthetic
// hosts give a version 5-M byte symbol (two interleaved 43-byte data blocks).
export function readQr(dataUrl: string) {
  const png = PNG.sync.read(Buffer.from(dataUrl.split(',')[1], 'base64'));
  const layout = QRCode.create('x', { version: 5 }).modules;
  const black = (i: number, j: number) => {
    const pos = (n: number) => Math.floor((n + 4.5) * png.width / 45);
    return png.data[(pos(i) * png.width + pos(j)) * 4] < 128 ? 1 : 0;
  };
  // M format bits 12:10, XOR the fixed format mask.
  const mask = ((black(8, 2) << 2) | (black(8, 3) << 1) | black(8, 4)) ^ 5;
  const bits: number[] = [];
  let up = true;
  for (let x = 36; x > 0; x -= 2) {
    if (x === 6) x--;
    for (let row = 0; row < 37; row++) {
      const i = up ? 36-row : row;
      for (const j of [x, x-1]) {
        if (layout.isReserved(i,j)) continue;
        const patterns = [(i+j)%2,i%2,j%3,(i+j)%3,(Math.floor(i/2)+Math.floor(j/3))%2,
          (i*j)%2+(i*j)%3, ((i*j)%2+(i*j)%3)%2, ((i*j)%3+(i+j)%2)%2];
        bits.push(black(i,j) ^ Number(patterns[mask] === 0));
      }
    }
    up = !up;
  }
  const words = [0,1].flatMap(k => Array.from({length:43}, (_,n) => bits.slice(16*n+8*k,16*n+8*k+8))).flat();
  const take = (n: number) => parseInt(words.splice(0,n).join(''),2);
  if (take(4) !== 4) throw new Error('Expected a byte-mode invitation');
  return String.fromCharCode(...Array.from({length:take(8)},()=>take(8)));
}
