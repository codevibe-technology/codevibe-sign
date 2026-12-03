import {
  LineCapStyle,
  LineJoinStyle,
  popGraphicsState,
  pushGraphicsState,
  rgb,
  setLineJoin,
  type PDFDocument,
  type PDFImage,
  type PDFPage,
  type RGB,
} from 'pdf-lib';
import { SignError } from '@codevibe_technology/sign-core';
import { drawLockup, lockupWidth } from './lockup';
import type { TextStyle } from './page-flow';

/** One SVG path of a vector logo, in the logo's own units with the y axis pointing down. */
export interface BrandPath {
  /** SVG path data, for example `M0 0H10V10H0Z`. */
  d: string;
  /** Fill colour as `#rrggbb`. */
  fill?: string;
  /** Stroke colour as `#rrggbb`. */
  stroke?: string;
  /** Stroke width in the logo's units. Default 1. */
  strokeWidth?: number;
  /** Round line caps and joins for the stroke. */
  round?: boolean;
}

/**
 * A logo drawn as vector paths (no font or image needed, sharp at any zoom) or a PNG image.
 * `width` and `height` are the vector logo's view box, from its top-left corner.
 */
export type BrandLogo =
  | { type: 'vector'; width: number; height: number; paths: BrandPath[] }
  | { type: 'png'; bytes: Uint8Array };

/**
 * Who provides the signing certificate and audit trail, shown where the Codevibe Sign lockup
 * is by default. Without a logo the name is printed instead.
 */
export interface CertificateBrand {
  /** For example your product or company name. Up to 100 characters. */
  name: string;
  logo?: BrandLogo;
}

/** A brand checked and, for a PNG, embedded in one document. */
export interface PreparedBrand {
  name: string;
  logo?:
    | { type: 'vector'; width: number; height: number; paths: BrandPath[] }
    | { type: 'png'; image: PDFImage };
}

const MAX_NAME = 100;
const MAX_PATHS = 500;
const COLOR = /^#[0-9a-fA-F]{6}$/;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

const invalid = (message: string, field: string) =>
  new SignError('VALIDATION', message, { field: `brand.${field}` });

const positive = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0;

function checkPath(path: BrandPath, index: number): void {
  const at = `logo.paths[${index}]`;
  if (typeof path?.d !== 'string' || path.d.trim() === '') {
    throw invalid('Each logo path needs its path data', `${at}.d`);
  }
  for (const key of ['fill', 'stroke'] as const) {
    const color = path[key];
    if (color !== undefined && !(typeof color === 'string' && COLOR.test(color))) {
      throw invalid(`A logo ${key} colour must be written as #rrggbb`, `${at}.${key}`);
    }
  }
  if (path.strokeWidth !== undefined && !positive(path.strokeWidth)) {
    throw invalid('A logo stroke width must be a positive number', `${at}.strokeWidth`);
  }
}

/** Checks a brand and embeds its PNG once, so every page of the document can draw it. */
export async function prepareBrand(
  doc: PDFDocument,
  brand: CertificateBrand | undefined,
): Promise<PreparedBrand | undefined> {
  if (brand === undefined) return undefined;
  const name = typeof brand?.name === 'string' ? brand.name.trim() : '';
  if (name === '' || name.length > MAX_NAME) {
    throw invalid(`The brand name must be 1 to ${MAX_NAME} characters`, 'name');
  }
  const logo = brand.logo;
  if (logo === undefined) return { name };
  if (logo.type === 'vector') {
    if (!positive(logo.width) || !positive(logo.height)) {
      throw invalid('A vector logo needs a positive width and height', 'logo');
    }
    if (!Array.isArray(logo.paths) || logo.paths.length === 0 || logo.paths.length > MAX_PATHS) {
      throw invalid(`A vector logo needs 1 to ${MAX_PATHS} paths`, 'logo.paths');
    }
    logo.paths.forEach(checkPath);
    return { name, logo: { type: 'vector', ...pick(logo) } };
  }
  if (logo.type === 'png') {
    const bytes = logo.bytes;
    if (!(bytes instanceof Uint8Array) || !PNG_SIGNATURE.every((b, i) => bytes[i] === b)) {
      throw invalid('The logo is not a PNG file', 'logo.bytes');
    }
    try {
      return { name, logo: { type: 'png', image: await doc.embedPng(bytes) } };
    } catch {
      throw invalid('The PNG logo could not be read', 'logo.bytes');
    }
  }
  throw invalid('The logo type must be vector or png', 'logo.type');
}

const pick = ({ width, height, paths }: { width: number; height: number; paths: BrandPath[] }) => ({
  width,
  height,
  paths: paths.map((p) => ({ ...p })),
});

/**
 * The size the brand is drawn at: `height` tall, or shorter when that would make it wider
 * than `maxWidth`. A name is set in `style`, shrunk to fit.
 */
export function brandSize(
  brand: PreparedBrand | undefined,
  height: number,
  maxWidth: number,
  style: TextStyle,
): { width: number; height: number; fontSize?: number } {
  if (!brand) return { width: lockupWidth(height), height };
  const logo = brand.logo;
  if (!logo) {
    const fontSize = Math.min(
      style.size,
      (style.size * maxWidth) / Math.max(style.font.widthOfTextAtSize(brand.name, style.size), 1),
    );
    return { width: style.font.widthOfTextAtSize(brand.name, fontSize), height, fontSize };
  }
  const natural =
    logo.type === 'vector'
      ? { width: logo.width, height: logo.height }
      : { width: logo.image.width, height: logo.image.height };
  const scale = Math.min(height / natural.height, maxWidth / natural.width);
  return { width: natural.width * scale, height: natural.height * scale };
}

function hex(color: string): RGB {
  const value = Number.parseInt(color.slice(1), 16);
  return rgb(((value >> 16) & 255) / 255, ((value >> 8) & 255) / 255, (value & 255) / 255);
}

/**
 * Draws the brand with its top-left corner at (`x`, `top`), sized by `brandSize`. Without a
 * brand it draws the Codevibe Sign lockup exactly as before.
 */
export function drawBrand(
  page: PDFPage,
  brand: PreparedBrand | undefined,
  box: { x: number; top: number; height: number; maxWidth: number },
  style: TextStyle,
): void {
  if (!brand) {
    drawLockup(page, { x: box.x, top: box.top, height: box.height });
    return;
  }
  const size = brandSize(brand, box.height, box.maxWidth, style);
  const logo = brand.logo;
  if (!logo) {
    const fontSize = size.fontSize ?? style.size;
    style.font.draw(page, brand.name, {
      x: box.x,
      y: box.top - box.height + (box.height - fontSize) / 2 + fontSize * 0.2,
      size: fontSize,
      color: style.color,
    });
    return;
  }
  if (logo.type === 'png') {
    page.drawImage(logo.image, {
      x: box.x,
      y: box.top - size.height,
      width: size.width,
      height: size.height,
    });
    return;
  }
  const scale = size.width / logo.width;
  for (const path of logo.paths) {
    const round = path.round === true && path.stroke !== undefined;
    if (round) page.pushOperators(pushGraphicsState(), setLineJoin(LineJoinStyle.Round));
    page.drawSvgPath(path.d, {
      x: box.x,
      y: box.top,
      scale,
      ...(path.fill ? { color: hex(path.fill) } : {}),
      ...(path.stroke
        ? {
            borderColor: hex(path.stroke),
            borderWidth: path.strokeWidth ?? 1,
            borderLineCap: round ? LineCapStyle.Round : LineCapStyle.Butt,
          }
        : {}),
    });
    if (round) page.pushOperators(popGraphicsState());
  }
}
