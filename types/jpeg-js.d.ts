declare module "jpeg-js" {
  interface JpegBuffer {
    data: Uint8Array;
    width: number;
    height: number;
    exifBuffer?: Uint8Array;
    comments?: string[];
  }

  interface DecodeOptions {
    colorTransform?: boolean;
    useTArray?: boolean;
    formatAsRGBA?: boolean;
    tolerantDecoding?: boolean;
    maxResolutionInMP?: number;
    maxMemoryUsageInMB?: number;
  }

  // Unused: quality is passed as the second argument to encode().
  type EncodeOptions = Record<string, never>;

  function decode(jpegData: Uint8Array, opts?: DecodeOptions): JpegBuffer;
  function encode(
    imageData: { data: Uint8Array; width: number; height: number },
    quality?: number,
  ): { data: Uint8Array; width: number; height: number };
}
