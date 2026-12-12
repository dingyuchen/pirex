// A minimal PNG encoder (8-bit RGBA, no filtering) for tests and the fake agents: known pixels in, a valid PNG out.
import zlib from "node:zlib";

export type Rgba = readonly [number, number, number, number];

function chunk(type: string, data: Buffer): Buffer {
	const length = Buffer.alloc(4);
	length.writeUInt32BE(data.length);
	const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
	const crc = Buffer.alloc(4);
	crc.writeUInt32BE(zlib.crc32(body));
	return Buffer.concat([length, body, crc]);
}

/** A `width`×`height` PNG whose pixel (x, y) is `pixel(x, y)`. */
export function encodePng(width: number, height: number, pixel: (x: number, y: number) => Rgba): Buffer {
	const header = Buffer.alloc(13);
	header.writeUInt32BE(width, 0);
	header.writeUInt32BE(height, 4);
	header[8] = 8; // bit depth
	header[9] = 6; // RGBA
	const raw = Buffer.alloc(height * (1 + width * 4));
	for (let y = 0; y < height; y++) {
		const row = y * (1 + width * 4);
		raw[row] = 0; // filter: none
		for (let x = 0; x < width; x++) {
			const [r, g, b, a] = pixel(x, y);
			raw.set([r, g, b, a], row + 1 + x * 4);
		}
	}
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		chunk("IHDR", header),
		chunk("IDAT", zlib.deflateSync(raw)),
		chunk("IEND", Buffer.alloc(0)),
	]);
}

/** A picture with a red upper half and a blue lower half. */
export const redOverBlue = (width: number, height: number): Buffer =>
	encodePng(width, height, (_x, y) => (y < height / 2 ? [255, 0, 0, 255] : [0, 0, 255, 255]));
