import { expect, test } from "vitest";
import { decodeBase64, encodeBase64 } from "../packages/trace/dist/index.js";

const utf8 = (value) => new Uint8Array(Buffer.from(value, "utf8"));
const reference = (bytes) => Buffer.from(bytes).toString("base64");

test("encodes the RFC 4648 vectors", () => {
    const vectors = [
        ["", ""],
        ["f", "Zg=="],
        ["fo", "Zm8="],
        ["foo", "Zm9v"],
        ["foob", "Zm9vYg=="],
        ["fooba", "Zm9vYmE="],
        ["foobar", "Zm9vYmFy"],
    ];
    for (const [input, expected] of vectors) {
        expect(encodeBase64(utf8(input))).toBe(expected);
        expect(Array.from(decodeBase64(expected))).toEqual(Array.from(utf8(input)));
    }
});

test("matches Buffer for every length and padding case", () => {
    for (let length = 0; length <= 64; length++) {
        const bytes = new Uint8Array(length);
        for (let i = 0; i < length; i++) bytes[i] = (i * 37 + length) & 0xff;
        const encoded = encodeBase64(bytes);
        expect(encoded).toBe(reference(bytes));
        expect(Array.from(decodeBase64(encoded))).toEqual(Array.from(bytes));
    }
});

test("encodes a full 20 KB trace chunk", () => {
    const bytes = new Uint8Array(20480);
    for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 131 + 7) & 0xff;
    const encoded = encodeBase64(bytes);
    expect(encoded).toBe(reference(bytes));
    expect(encoded.length).toBe(27308);
    expect(Array.from(decodeBase64(encoded))).toEqual(Array.from(bytes));
});
