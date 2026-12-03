import { PDFDocument, PDFString } from 'pdf-lib';
import {
  type AuditEvent,
  type Document,
  type Envelope,
  type IsoDateTime,
  type Recipient,
} from '@codevibe_technology/sign-core';
import { ROLE_LABELS, STATUS_LABELS, authLabel, shortHash } from './certificate-text';
import { drawAuditTrail } from './audit-trail';
import { embedFonts, type FontSet } from './fonts';
import { loadPdf } from './inspect';
import { maskEmail, maskPhone } from './mask';
import { A4, CONTENT_WIDTH, MARGIN, PageFlow, type Box, type Part } from './page-flow';
import {
  brandSize,
  drawBrand,
  prepareBrand,
  type CertificateBrand,
  type PreparedBrand,
} from './brand';
import { drawQr, qrModules } from './qr';
import { assertTimeZone, formatSigningTime, formatUtc, parseDate } from './time';

/** Who sent the envelope, as the certificate names them. */
export interface CertificateSender {
  name: string;
  /** The company or workspace the sender acts for. */
  organization?: string;
  /** Printed masked, for example `m****@example.com`. */
  email?: string;
}

export interface CertificateData {
  envelope: Envelope;
  /** The document this file was produced from; its `sha256` is the original file's hash. */
  document: Document;
  /** The envelope's audit events, in order. */
  events: AuditEvent[];
  /** IANA time zone shown next to UTC, for example "Asia/Kolkata". */
  timeZone?: string;
  /** When the certificate was produced. Defaults to now. */
  generatedAt?: IsoDateTime;
  sender?: CertificateSender;
  /**
   * Link to a page that shows this signing's record and audit trail. Printed as a QR code,
   * which is also a link in PDF readers; the address itself is not printed.
   */
  recordUrl?: string;
  /**
   * A short line from whoever sent the envelope, printed at the end, for example a company
   * registration number.
   */
  note?: string;
  /**
   * The Aadhaar eSign of a completed envelope, as read from the signed file: that signer's
   * row shows the name and issuer of their eSign certificate and the time of the signature.
   */
  esign?: CertificateEsign;
  /**
   * Who provides the certificate, drawn under "Signing certificate provided by:" in place of
   * the Codevibe Sign lockup, and on the audit trail pages that go with it.
   */
  brand?: CertificateBrand;
}

/** An Aadhaar eSign on the signed document, as its digital signature tells it. */
export interface CertificateEsign {
  recipientId: string;
  /** The eSign provider, for example "leegality". */
  provider: string;
  /** The provider's test environment: the certificate says the signature has no legal effect. */
  sandbox?: boolean;
  /** Subject name of the signer's eSign certificate, for example "Prakriti S Iyer". */
  signerName?: string;
  /** Who issued that certificate, for example an eSign provider licensed by the CCA. */
  issuer?: string;
  /** When the eSign was made: the signature's timestamp, else its signing time. */
  signedAt?: IsoDateTime;
  /** SHA-256 of the signed document as delivered, with the Aadhaar eSign and the seal. */
  signedFileSha256?: string;
}

export interface CertificateOptions {
  /**
   * TrueType or OpenType font tried first for names and titles. Without one, text the
   * standard fonts cannot draw uses the bundled Noto fonts.
   */
  font?: Uint8Array;
  /** Largest accepted input PDF, in bytes. Defaults to 25 MB. */
  maxBytes?: number;
}

const QR_SIZE = 104;
const QR_GUTTER = 20;
/**
 * The "provided by" lockup under the QR code, in points tall: about a line and a half of body
 * text, so the brand stays small and quiet next to the signing record.
 */
const LOCKUP_HEIGHT = 12;
/** The side column is as wide as the QR code; its caption and the lockup centre under it. */
const SIDE_WIDTH = QR_SIZE;
const PROVIDED_BY = 'Signing certificate provided by:';

const SEALED_FILE_LINE =
  'This file is sealed with a digital signature that covers every page, including this one. ' +
  'Any change made after sealing breaks the seal.';
const ESIGN_LINE =
  'This certificate goes with a document signed with Aadhaar eSign. The signed document ' +
  'carries the Aadhaar eSign and then a seal, two digital signatures a PDF reader can check; ' +
  'nothing was added to its pages. This certificate and the audit trail are sealed on their own.';
const STANDALONE_LINE =
  'This certificate summarises a completed signing. The signed document is sealed with a ' +
  'digital signature, and any change made to it after sealing breaks the seal.';

interface Acted {
  actedAt?: string;
  declinedAt?: string;
}

/** When each recipient signed, approved or declined, from the audit events. */
function actionsByRecipient(events: AuditEvent[]): Map<string, Acted> {
  const result = new Map<string, Acted>();
  for (const event of events) {
    if (!event.recipientId) {
      continue;
    }
    const acted = result.get(event.recipientId) ?? {};
    result.set(event.recipientId, acted);
    if (event.action === 'recipient.signed' || event.action === 'recipient.approved') {
      acted.actedAt = event.at;
    }
    if (event.action === 'recipient.declined') {
      acted.declinedAt = event.at;
    }
  }
  return result;
}

function contact(recipient: Recipient): string {
  if (recipient.email) {
    return maskEmail(recipient.email);
  }
  return recipient.phone ? maskPhone(recipient.phone) : '';
}

function addLink(doc: PDFDocument, box: Box, url: string): void {
  const annotation = doc.context.register(
    doc.context.obj({
      Type: 'Annot',
      Subtype: 'Link',
      Rect: [box.x, box.bottom, box.x + box.width, box.top],
      Border: [0, 0, 0],
      A: { Type: 'Action', S: 'URI', URI: PDFString.of(url) },
    }),
  );
  box.page.node.addAnnot(annotation);
}

function drawCertificate(
  doc: PDFDocument,
  fonts: FontSet,
  data: CertificateData,
  closing: string,
  brand: PreparedBrand | undefined,
): void {
  const { envelope, document, events, timeZone } = data;
  if (timeZone) {
    assertTimeZone(timeZone);
  }
  const modules = data.recordUrl ? qrModules(data.recordUrl) : undefined;
  const recordUrl = data.recordUrl && modules ? new URL(data.recordUrl).href : undefined;

  const flow = new PageFlow(doc, fonts, 'Signing certificate');
  const body = flow.style('body');
  const small = flow.style('small');
  const zoned = timeZone !== undefined && timeZone !== 'UTC';

  /** The time in the workspace's zone with UTC under it, or UTC alone. */
  const moment = (value: string, nameZone = false): Part[] => {
    const date = parseDate(value);
    if (!date) {
      return [{ text: value, style: body }];
    }
    if (!zoned) {
      return [{ text: formatUtc(date), style: body }];
    }
    return [
      {
        text: formatSigningTime(value, timeZone) + (nameZone ? ` (${timeZone})` : ''),
        style: body,
      },
      { text: formatUtc(date), style: small },
    ];
  };

  flow.newPage();
  const top = flow.y;
  const first = flow.page;
  const summaryWidth = CONTENT_WIDTH - SIDE_WIDTH - QR_GUTTER;

  flow.field(
    'Document',
    [
      { text: envelope.title, style: flow.style('strong') },
      {
        text: `${document.name} · ${document.pageCount} ${document.pageCount === 1 ? 'page' : 'pages'}`,
        style: small,
      },
    ],
    summaryWidth,
  );
  flow.field('Envelope ID', [{ text: envelope.id, style: flow.style('mono') }], summaryWidth);
  const esign = data.esign;
  const esigner = esign && envelope.recipients.find((r) => r.id === esign.recipientId);
  flow.field('Status', [{ text: STATUS_LABELS[envelope.status], style: body }], summaryWidth);
  if (envelope.completedAt) {
    flow.field('Completed', moment(envelope.completedAt, true), summaryWidth);
  } else if (envelope.sentAt) {
    flow.field('Sent', moment(envelope.sentAt, true), summaryWidth);
  }
  if (data.sender) {
    const { name, organization, email } = data.sender;
    const who = organization && organization !== name ? `${name}, ${organization}` : name;
    flow.field(
      'Sender',
      [{ text: who, style: body }, ...(email ? [{ text: maskEmail(email), style: small }] : [])],
      summaryWidth,
    );
  }

  // The side column: the QR code with its caption, then who provided the certificate.
  const right = A4.width - MARGIN;
  let side = top;
  if (modules && recordUrl) {
    const x = right - QR_SIZE;
    drawQr(first, modules, { x, top, size: QR_SIZE });
    addLink(doc, { page: first, x, top, bottom: top - QR_SIZE, width: QR_SIZE }, recordUrl);
    const caption = 'Scan to check this document';
    small.font.draw(first, caption, {
      x: x + (QR_SIZE - small.font.widthOfTextAtSize(caption, small.size)) / 2,
      y: top - QR_SIZE - small.size - 2,
      size: small.size,
      color: small.color,
    });
    side = top - QR_SIZE - small.size - 16;
  }
  const centred = (width: number) => right - SIDE_WIDTH + Math.max(0, (SIDE_WIDTH - width) / 2);
  small.font.draw(first, PROVIDED_BY, {
    x: centred(small.font.widthOfTextAtSize(PROVIDED_BY, small.size)),
    y: side - small.size,
    size: small.size,
    color: small.color,
  });
  const lockupTop = side - small.size - 4;
  const strong = flow.style('strong');
  const mark = brandSize(brand, LOCKUP_HEIGHT, SIDE_WIDTH, strong);
  drawBrand(
    first,
    brand,
    { x: centred(mark.width), top: lockupTop, height: LOCKUP_HEIGHT, maxWidth: SIDE_WIDTH },
    strong,
  );
  if (flow.page === first) {
    flow.y = Math.min(flow.y, lockupTop - LOCKUP_HEIGHT - 10);
  }

  flow.section('Signers', 60);
  const acted = actionsByRecipient(events);
  const recipients = [...envelope.recipients].sort((a, b) => a.order - b.order);
  const widths = { name: 150, contact: 120, method: 105 };
  flow.table(
    [
      { title: 'Name', width: widths.name },
      { title: 'Email or phone', width: widths.contact },
      { title: 'Method', width: widths.method },
      {
        title: zoned ? `Signed (${timeZone} and UTC)` : 'Signed (UTC)',
        width: CONTENT_WIDTH - widths.name - widths.contact - widths.method,
      },
    ],
    recipients.map((recipient) => {
      const seen = acted.get(recipient.id) ?? {};
      const done =
        seen.actedAt ??
        (recipient.status === 'signed' || recipient.status === 'approved'
          ? recipient.actedAt
          : undefined);
      const declined =
        seen.declinedAt ?? (recipient.status === 'declined' ? recipient.actedAt : undefined);
      let when: Part[];
      if (esign && esigner && recipient.id === esigner.id && !declined) {
        when = [
          ...(esign.signedAt ? moment(esign.signedAt) : done ? moment(done) : []),
          ...(esign.signerName
            ? [{ text: `eSign certificate: ${esign.signerName}`, style: small }]
            : []),
          ...(esign.issuer ? [{ text: `Issued by ${esign.issuer}`, style: small }] : []),
        ];
        if (when.length === 0) when = [{ text: 'Not yet', style: body }];
      } else if (declined) {
        when = [{ text: 'Declined', style: body }, ...moment(declined)];
        if (recipient.declineReason) {
          when.push({
            text: `Reason: ${recipient.declineReason}`,
            style: small,
          });
        }
      } else if (done) {
        when = moment(done);
      } else {
        when = [{ text: recipient.role === 'viewer' ? 'Copy only' : 'Not yet', style: body }];
      }
      return [
        [
          { text: recipient.name, style: body },
          { text: ROLE_LABELS[recipient.role], style: small },
        ],
        [{ text: contact(recipient), style: body }],
        [
          {
            text:
              recipient.role === 'viewer'
                ? ''
                : esign && recipient.id === esigner?.id
                  ? authLabel({
                      auth: 'aadhaar',
                      esign: {
                        provider: esign.provider,
                        status: 'signed',
                        ...(esign.sandbox ? { sandbox: true } : {}),
                      },
                    })
                  : authLabel(recipient),
            style: body,
          },
        ],
        when,
      ];
    }),
  );

  const auditHead = envelope.auditHead ?? events[events.length - 1]?.hash;
  flow.section('Document fingerprint', 60);
  flow.paragraph(shortHash(document.sha256), {
    ...flow.style('mono'),
    font: fonts.mono,
    size: 11,
  });
  flow.gap(1);
  flow.paragraph(document.sha256, flow.style('monoSmall'));
  flow.paragraph('SHA-256 of the document as it was sent for signing.', small);
  if (esign?.signedFileSha256) {
    flow.gap(3);
    flow.paragraph(esign.signedFileSha256, flow.style('monoSmall'));
    flow.paragraph('SHA-256 of the signed document, with the Aadhaar eSign and the seal.', small);
  }
  if (auditHead) {
    flow.gap(3);
    flow.paragraph(
      `Audit trail when sealed: ${events.length} ${events.length === 1 ? 'event' : 'events'}, chain head`,
      small,
    );
    flow.paragraph(auditHead, flow.style('monoSmall'));
  }

  flow.gap(10);
  const label = flow.style('label');
  flow.paragraph(
    recordUrl ? `${closing} Scan the code to see the live status and the audit trail.` : closing,
    label,
  );
  const note = data.note?.replace(/\s+/g, ' ').trim().slice(0, 500);
  if (note) {
    flow.gap(3);
    flow.paragraph(note, label);
  }

  flow.footers(`Envelope ${envelope.id}`, formatUtc(new Date(data.generatedAt ?? Date.now())));
}

/**
 * Appends an A4 page titled "Signing certificate": the document, envelope id, status and
 * completion time, the sender, every signer with masked contact details, how they proved
 * who they are and when they signed, the document's SHA-256 and, when `recordUrl` is given,
 * a QR code that opens the public record, and who provided the certificate. It fits one page for a usual envelope and
 * continues on further pages when there are many signers.
 */
export async function appendCertificate(
  pdfBytes: Uint8Array,
  data: CertificateData,
  options: CertificateOptions = {},
): Promise<Uint8Array> {
  const doc = await loadPdf(pdfBytes, { maxBytes: options.maxBytes });
  const fonts = await embedFonts(doc, options.font);
  drawCertificate(doc, fonts, data, SEALED_FILE_LINE, await prepareBrand(doc, data.brand));
  await fonts.finish();
  return doc.save();
}

/**
 * The same certificate as a PDF of its own, without the document: something to hand to a
 * person who should see who signed and when, but not what was signed. Pass several
 * certificates to put one after another in a single file.
 */
export async function certificatePdf(
  data: CertificateData | CertificateData[],
  options: Pick<CertificateOptions, 'font'> = {},
): Promise<Uint8Array> {
  const list = Array.isArray(data) ? data : [data];
  const doc = await PDFDocument.create();
  const fonts = await embedFonts(doc, options.font);
  // One embedded copy of each brand, however many certificates carry it.
  const brands = new Map<CertificateBrand, PreparedBrand | undefined>();
  for (const item of list) {
    if (item.brand && !brands.has(item.brand)) {
      brands.set(item.brand, await prepareBrand(doc, item.brand));
    }
  }
  for (const item of list) {
    const brand = item.brand ? brands.get(item.brand) : undefined;
    drawCertificate(doc, fonts, item, item.esign ? ESIGN_LINE : STANDALONE_LINE, brand);
  }
  const title = list[0]?.envelope.title;
  doc.setTitle(title ? `Signing certificate: ${title}` : 'Signing certificate');
  await fonts.finish();
  return doc.save();
}

/**
 * The certificate followed by the envelope's audit trail, in one PDF: what the parties of a
 * document signed with Aadhaar eSign get next to it, since nothing can be added to the pages
 * of the signed file. Network addresses are printed only with `networkAddresses`.
 */
export async function certificateWithAuditTrailPdf(
  data: CertificateData,
  options: Pick<CertificateOptions, 'font'> & { networkAddresses?: boolean } = {},
): Promise<Uint8Array> {
  if (data.timeZone) {
    assertTimeZone(data.timeZone);
  }
  const doc = await PDFDocument.create();
  const fonts = await embedFonts(doc, options.font);
  const brand = await prepareBrand(doc, data.brand);
  drawCertificate(doc, fonts, data, data.esign ? ESIGN_LINE : STANDALONE_LINE, brand);
  drawAuditTrail(
    doc,
    fonts,
    {
      envelope: data.envelope,
      events: data.events,
      ...(data.timeZone ? { timeZone: data.timeZone } : {}),
      ...(data.generatedAt ? { generatedAt: data.generatedAt } : {}),
      ...(data.recordUrl ? { recordUrl: data.recordUrl } : {}),
    },
    options.networkAddresses ? { networkAddresses: true } : {},
    brand,
  );
  doc.setTitle(`Signing certificate and audit trail: ${data.envelope.title}`);
  await fonts.finish();
  return doc.save();
}
