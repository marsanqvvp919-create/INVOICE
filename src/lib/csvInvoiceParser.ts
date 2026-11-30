import { Clinic, Product, Shipment, ShipmentItem, Warehouse, SystemSettings } from '../types';
import { SAMPLE_CLINICS_MASTER } from '../data/sampleClinicProductData';
import { resolveBatchInvoiceNumbers, formatStandardInvoiceNo, isValidInvoiceNumberString } from './invoiceSequence';
import { todayLocal } from './date';

export interface ParsedCsvRow {
  rawRowIndex: number;
  clinicNameRaw: string;
  recipientRaw: string;
  invoiceNoRaw: string;
  productNameRaw: string;
  qtyRaw: number;
  extraColumns: string[];
}

export interface ClinicDataValidation {
  isIncomplete: boolean;
  missingFieldLabels: string[]; // e.g. ['クリニック名英語表記', '医師名英語表記', '電話番号', 'インボイス用英語住所']
  missingFields: {
    nameEn: boolean;         // クリニック名英語表記
    doctorNameEn: boolean;   // 医師名英語表記
    phone: boolean;          // 電話番号
    addressEn: boolean;      // インボイス用英語住所
  };
  hasNameEn: boolean;
  hasDoctorNameEn: boolean;
  hasPhone: boolean;
  hasAddressEn: boolean;
}

/**
 * Validates whether the clinic has all 4 required fields for commercial invoice creation:
 * 1. クリニック名英語表記 (nameEn)
 * 2. 医師名英語表記 (doctorNameEn)
 * 3. 電話番号 (phone)
 * 4. インボイス用英語住所 (addressEn)
 */
export function validateClinicInvoiceCompleteness(clinic: Partial<Clinic> | null | undefined): ClinicDataValidation {
  const hasNameEn = Boolean(clinic?.nameEn && clinic.nameEn.trim());
  const cleanDocEn = clinic?.doctorNameEn ? clinic.doctorNameEn.replace(/^Dr\.?\s*/i, '').trim() : (clinic?.contactPersonEn ? clinic.contactPersonEn.replace(/^Dr\.?\s*/i, '').trim() : '');
  const hasDoctorNameEn = Boolean(cleanDocEn);
  const hasPhone = Boolean(clinic?.phone && clinic.phone.trim());
  const hasAddressEn = Boolean(clinic?.addressEn && clinic.addressEn.trim());

  const missingFieldLabels: string[] = [];
  if (!hasNameEn) missingFieldLabels.push('クリニック名英語表記');
  if (!hasDoctorNameEn) missingFieldLabels.push('医師名英語表記');
  if (!hasPhone) missingFieldLabels.push('電話番号');
  if (!hasAddressEn) missingFieldLabels.push('インボイス用英語住所');

  return {
    isIncomplete: missingFieldLabels.length > 0,
    missingFieldLabels,
    missingFields: {
      nameEn: !hasNameEn,
      doctorNameEn: !hasDoctorNameEn,
      phone: !hasPhone,
      addressEn: !hasAddressEn,
    },
    hasNameEn,
    hasDoctorNameEn,
    hasPhone,
    hasAddressEn,
  };
}

export interface ParsedClinicAllocation {
  id: string; // temporary key
  clinicNameCsv: string;
  matchedClinic: Clinic | null;
  isDbMatched: boolean;
  dbLookupSource: 'FIRESTORE' | 'MASTER_PRESET' | 'UNMATCHED';
  
  // Recipient info: strictly from DB as user instructed
  doctorNameEnFromDb: string;
  doctorNameJaFromDb: string;
  csvIgnoredRecipient: string;
  
  // Invoice No: reflected from CSV if present, or system-generated if absent
  systemGeneratedInvoiceNo: string;
  csvIgnoredInvoiceNo: string;
  isInvoiceNoFromCsv?: boolean;
  isCollisionAvoided?: boolean;
  sequenceNumber?: number;
  trackingNo?: string;

  // Validation alert details for required invoice fields
  clinicValidation: ClinicDataValidation;
  
  items: {
    id: string;
    productNameCsv: string;
    matchedProduct: Product | null;
    isProductDbMatched: boolean;
    sku: string;
    nameEn: string;
    nameJa: string;
    qty: number;
    unit: string;
    unitPrice: number;
    amount: number;
    weight: number;
    totalWeight: number;
    hsCode: string;
    countryOfOrigin: string;
  }[];

  totalQty: number;
  totalAmount: number;
  totalWeight: number;
  isValid: boolean;
  warnings: string[];
}

export interface CsvParseResult {
  allocations: ParsedClinicAllocation[];
  totalClinics: number;
  totalShipments: number;
  totalItemsCount: number;
  totalQuantity: number;
  totalAmount: number;
  unmatchedClinicsCount: number;
  incompleteClinicsCount: number;
  unmatchedProductsCount: number;
  detectedColumns: {
    clinicCol: number;
    recipientCol: number;
    invoiceCol: number;
    productCol: number;
    qtyCol: number;
  };
  warnings: string[];
}

/**
 * Standard CSV line splitter handling quoted strings with commas and escaped quotes
 */
export function parseCsvText(text: string): string[][] {
  const lines: string[][] = [];
  // Remove UTF-8 BOM if present
  const cleanText = text.replace(/^\uFEFF/, '');
  const rawLines = cleanText.split(/\r\n|\n|\r/);

  for (const rawLine of rawLines) {
    if (!rawLine.trim()) continue;

    const row: string[] = [];
    let insideQuotes = false;
    let currentCell = '';

    for (let i = 0; i < rawLine.length; i++) {
      const char = rawLine[i];
      const nextChar = rawLine[i + 1];

      if (char === '"') {
        if (insideQuotes && nextChar === '"') {
          currentCell += '"';
          i++; // skip escaped quote
        } else {
          insideQuotes = !insideQuotes;
        }
      } else if (char === ',' && !insideQuotes) {
        row.push(currentCell.trim());
        currentCell = '';
      } else {
        currentCell += char;
      }
    }
    row.push(currentCell.trim());
    lines.push(row);
  }

  return lines;
}

/**
 * String normalization for matching
 */
function normalizeStr(str: string): string {
  return (str || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s\u3000]+/g, '') // remove all half-width and full-width spaces
    .replace(/[（\(][^\)]*[）\)]/g, '') // remove parenthesized details
    .replace(/[-_・.#/]/g, '') // remove punctuation: hyphens, underscores, dots, hashes, slashes
    .trim();
}

/**
 * Standardize common packaging/product variants like "No.1" / "No 1" / "1"
 */
function canonicalProductKey(str: string): string {
  return normalizeStr(str)
    .replace(/no\.?(\d+)/g, '$1') // e.g. "no.1" -> "1", "no1" -> "1"
    .replace(/number(\d+)/g, '$1')
    .replace(/#(\d+)/g, '$1');
}

/**
 * Find clinic in user's DB or fallback sample master with tiered precision
 */
export function findMatchingClinic(
  clinicName: string, 
  dbClinics: Clinic[]
): { clinic: Clinic | null; source: 'FIRESTORE' | 'MASTER_PRESET' | 'UNMATCHED' } {
  if (!clinicName) return { clinic: null, source: 'UNMATCHED' };

  const cleanName = clinicName.trim();
  const cleanLower = cleanName.toLowerCase();
  const normalized = normalizeStr(cleanName);

  // Tier 1: Exact match in Firestore
  const exactDb = dbClinics.find(c => 
    c.name.trim() === cleanName || 
    (c.nameEn && c.nameEn.trim().toLowerCase() === cleanLower)
  );
  if (exactDb) return { clinic: exactDb, source: 'FIRESTORE' };

  // Tier 2: Exact match in Sample Master Preset
  const exactPreset = SAMPLE_CLINICS_MASTER.find(c => 
    c.name.trim() === cleanName || 
    (c.nameEn && c.nameEn.trim().toLowerCase() === cleanLower)
  );
  if (exactPreset) {
    return { 
      clinic: { id: `preset_${exactPreset.clinicId}`, ...exactPreset, createdAt: new Date().toISOString() }, 
      source: 'MASTER_PRESET' 
    };
  }

  // Tier 3: Normalized exact match in Firestore
  const normExactDb = dbClinics.find(c => {
    const cNormJa = normalizeStr(c.name);
    const cNormEn = normalizeStr(c.nameEn || '');
    return cNormJa === normalized || cNormEn === normalized;
  });
  if (normExactDb) return { clinic: normExactDb, source: 'FIRESTORE' };

  // Tier 4: Normalized exact match in Sample Master Preset
  const normExactPreset = SAMPLE_CLINICS_MASTER.find(c => {
    const pNormJa = normalizeStr(c.name);
    const pNormEn = normalizeStr(c.nameEn || '');
    return pNormJa === normalized || pNormEn === normalized;
  });
  if (normExactPreset) {
    return { 
      clinic: { id: `preset_${normExactPreset.clinicId}`, ...normExactPreset, createdAt: new Date().toISOString() }, 
      source: 'MASTER_PRESET' 
    };
  }

  // Tier 5: Safe substring match with minimum length constraints (prevent short strings matching)
  if (normalized.length >= 4) {
    const safeSubDb = dbClinics.find(c => {
      const cNormJa = normalizeStr(c.name);
      const cNormEn = normalizeStr(c.nameEn || '');
      if (cNormJa.length < 4 && cNormEn.length < 4) return false;
      return (cNormJa.length >= 4 && (cNormJa.includes(normalized) || normalized.includes(cNormJa))) ||
             (cNormEn.length >= 4 && (cNormEn.includes(normalized) || normalized.includes(cNormEn)));
    });
    if (safeSubDb) return { clinic: safeSubDb, source: 'FIRESTORE' };

    const safeSubPreset = SAMPLE_CLINICS_MASTER.find(c => {
      const pNormJa = normalizeStr(c.name);
      const pNormEn = normalizeStr(c.nameEn || '');
      if (pNormJa.length < 4 && pNormEn.length < 4) return false;
      return (pNormJa.length >= 4 && (pNormJa.includes(normalized) || normalized.includes(pNormJa))) ||
             (pNormEn.length >= 4 && (pNormEn.includes(normalized) || normalized.includes(pNormEn)));
    });
    if (safeSubPreset) {
      return { 
        clinic: { id: `preset_${safeSubPreset.clinicId}`, ...safeSubPreset, createdAt: new Date().toISOString() }, 
        source: 'MASTER_PRESET' 
      };
    }
  }

  return { clinic: null, source: 'UNMATCHED' };
}

/**
 * Find product strictly in user's DB (dbProducts) with tiered precision.
 * NEVER references sample presets or hardcoded values.
 */
export function findMatchingProduct(
  productName: string, 
  dbProducts: Product[]
): { product: Product | null; source: 'FIRESTORE' | 'UNMATCHED' } {
  if (!productName || !productName.trim()) return { product: null, source: 'UNMATCHED' };

  const cleanName = productName.trim();
  const cleanLower = cleanName.toLowerCase();
  const normalized = normalizeStr(cleanName);
  const canonTarget = canonicalProductKey(cleanName);

  // -------------------------------------------------------------
  // Tier 1: Exact case-insensitive matches (Highest confidence)
  // -------------------------------------------------------------
  const exactDb = dbProducts.find(p => 
    (p.nameEn && p.nameEn.trim().toLowerCase() === cleanLower) ||
    (p.nameJa && p.nameJa.trim().toLowerCase() === cleanLower) ||
    (p.sku && p.sku.trim().toLowerCase() === cleanLower) ||
    (p.productId && p.productId.trim().toLowerCase() === cleanLower)
  );
  if (exactDb) return { product: exactDb, source: 'FIRESTORE' };

  // -------------------------------------------------------------
  // Tier 2: Canonical Exact Matches (Resolves "No.1" vs "1" etc.)
  // -------------------------------------------------------------
  const canonDb = dbProducts.find(p => {
    if ((!p.nameEn || p.nameEn.trim().length <= 1) && cleanLower.length > 2) return false;
    return (p.nameEn && canonicalProductKey(p.nameEn) === canonTarget) || 
           (p.nameJa && canonicalProductKey(p.nameJa) === canonTarget) ||
           (p.sku && canonicalProductKey(p.sku) === canonTarget);
  });
  if (canonDb) return { product: canonDb, source: 'FIRESTORE' };

  // -------------------------------------------------------------
  // Tier 3: Normalized Exact Matches (Symbols/spaces removed)
  // -------------------------------------------------------------
  const normExactDb = dbProducts.find(p => {
    if ((!p.nameEn || p.nameEn.trim().length <= 1) && cleanLower.length > 2) return false;
    return (p.nameEn && normalizeStr(p.nameEn) === normalized) || 
           (p.nameJa && normalizeStr(p.nameJa) === normalized) ||
           (p.sku && normalizeStr(p.sku) === normalized);
  });
  if (normExactDb) return { product: normExactDb, source: 'FIRESTORE' };

  // -------------------------------------------------------------
  // Tier 4: Safe Substring / Fuzzy match with strict thresholds against dbProducts
  // -------------------------------------------------------------
  if (normalized.length >= 3) {
    let bestDbMatch: { product: Product; score: number } | null = null;
    for (const p of dbProducts) {
      const pNormEn = normalizeStr(p.nameEn || '');
      const pNormJa = normalizeStr(p.nameJa || '');
      const pNormSku = normalizeStr(p.sku || '');
      
      const checkCandidate = (candNorm: string) => {
        if (candNorm.length < 3) return 0;
        if (candNorm === normalized) return 1.0;
        if (candNorm.includes(normalized)) return normalized.length / candNorm.length;
        if (normalized.includes(candNorm)) return candNorm.length / normalized.length;
        return 0;
      };

      const score = Math.max(checkCandidate(pNormEn), checkCandidate(pNormJa), checkCandidate(pNormSku));
      if (score >= 0.70) {
        if (!bestDbMatch || score > bestDbMatch.score) {
          bestDbMatch = { product: p, score };
        }
      }
    }
    if (bestDbMatch) return { product: bestDbMatch.product, source: 'FIRESTORE' };
  }

  return { product: null, source: 'UNMATCHED' };
}

/**
 * インボイス番号の列かどうか（見出しは小文字化済み）。
 * 「Invoice Date」「Invoice Value」など、番号ではない invoice 列は対象外にする。
 */
function isInvoiceNumberHeader(c: string): boolean {
  const looksLikeInvoice =
    c.includes('invoice number') || c.includes('invoice no') || c.includes('インボイス番号') ||
    c.includes('請求書番号') || c.includes('請求番号') || c.includes('inv no') || c.includes('inv#') ||
    (c.includes('invoice') && !c.includes('drive'));
  if (!looksLikeInvoice) return false;
  const notANumberColumn = /date|日付|日時|value|amount|金額|price|total|合計|currency|通貨|type|種別/.test(c);
  return !notANumberColumn;
}

/** 2026/10/15・2026-10-15・2026.10.15 のような日付だけの値（インボイス番号ではない） */
function isDateOnlyValue(v: string): boolean {
  return /^\d{2,4}[\/\-.]\d{1,2}[\/\-.]\d{1,4}$/.test(v.trim());
}

/**
 * Core parsing and database matching engine according to user requirements:
 * 1. Column A: Clinic name (check DB, pull matched clinic details)
 * 2. Column B: Ignore CSV value! Pull recipient/doctor name strictly from DB
 * 3. Column C: Ignore CSV value! Generate invoice number automatically by system
 * 4. Column E (or D depending on file structure): Product name (look up in DB)
 * 5. Column F (or E): Quantity
 * 6. Column G+: Ignore
 */
export function parseShippingCsv(
  csvText: string,
  dbClinics: Clinic[],
  dbProducts: Product[],
  settings?: SystemSettings,
  columnMappingOverride?: {
    productCol?: number;
    qtyCol?: number;
  },
  existingShipments?: Shipment[],
  targetShippingDate?: string,
  customInvoicePrefix?: string,
  customStartSeq?: number
): CsvParseResult {
  const rawRows = parseCsvText(csvText);
  const warnings: string[] = [];

  if (rawRows.length === 0) {
    return {
      allocations: [],
      totalClinics: 0,
      totalShipments: 0,
      totalItemsCount: 0,
      totalQuantity: 0,
      totalAmount: 0,
      unmatchedClinicsCount: 0,
      incompleteClinicsCount: 0,
      unmatchedProductsCount: 0,
      detectedColumns: { clinicCol: 0, recipientCol: 1, invoiceCol: 2, productCol: 3, qtyCol: 4 },
      warnings: ['CSVデータが空です。']
    };
  }

  // Column detection (-1 indicates column not explicitly identified)
  let clinicCol = 0;
  let recipientCol = 1;
  let invoiceCol = -1;
  let productCol = 3;
  let qtyCol = 4;
  let trackingCol = -1;
  let itemNoCol = -1;

  let startRowIdx = 0;
  let bestHeaderRowIdx = -1;
  let bestMatchScore = 0;

  // Scan first 10 rows to locate the real table header row with highest confidence
  for (let r = 0; r < Math.min(rawRows.length, 10); r++) {
    const row = rawRows[r];
    let score = 0;
    let hasClinic = false;
    let hasProduct = false;
    let hasQty = false;

    row.forEach(cell => {
      const c = cell.toLowerCase().trim();
      if (!c) return;
      if (c.includes('company') || c.includes('clinic') || c.includes('クリニック') || c.includes('医院') || c.includes('配送先') || c.includes('納品先') || c.includes('顧客')) {
        score++;
        hasClinic = true;
      } else if (c.includes('recipient') || c.includes('受取') || c.includes('宛名') || c.includes('医師') || c.includes('担当') || c.includes('ドクター')) {
        score++;
      } else if (isInvoiceNumberHeader(c)) {
        score++;
      } else if (c.includes('packaging items') || c.includes('packaging') || c.includes('product name') || c.includes('product') || c.includes('品名') || c.includes('製剤名') || c.includes('製剤') || c.includes('商品名') || c.includes('商品') || (c.includes('item') && !c.includes('number') && !c.includes('no') && !c.includes('code') && !c.includes('sku') && !c.includes('count'))) {
        score++;
        hasProduct = true;
      } else if (c.includes('quantity') || c.includes('qty') || c.includes('個数') || c.includes('数量') || c.includes('本数') || c.includes('箱数')) {
        score++;
        hasQty = true;
      } else if (c.includes('tracking number') || c.includes('tracking no') || c.includes('tracking') || c.includes('追跡番号') || c.includes('送り状') || c.includes('伝票番号') || c.includes('問合せ番号')) {
        score++;
      } else if (c.includes('item number') || c.includes('item no') || c.includes('sku') || c.includes('品番') || c.includes('商品コード')) {
        score++;
      }
    });

    // A genuine table header must match at least 2 distinct categories, and must contain clinic or (product and qty)
    if (score >= 2 && (hasClinic || (hasProduct && hasQty)) && score > bestMatchScore) {
      bestMatchScore = score;
      bestHeaderRowIdx = r;
    }
  }

  // If header found, extract column indices from the best matching header row
  if (bestHeaderRowIdx >= 0) {
    startRowIdx = bestHeaderRowIdx + 1;
    const headerRow = rawRows[bestHeaderRowIdx];
    headerRow.forEach((cell, idx) => {
      const c = cell.toLowerCase().trim();
      if (!c) return;
      if (c.includes('company') || c.includes('clinic') || c.includes('クリニック') || c.includes('医院') || c.includes('配送先') || c.includes('納品先') || c.includes('顧客')) {
        clinicCol = idx;
      } else if (c.includes('recipient') || c.includes('受取') || c.includes('宛名') || c.includes('医師') || c.includes('担当') || c.includes('ドクター')) {
        recipientCol = idx;
      } else if (isInvoiceNumberHeader(c)) {
        invoiceCol = idx;
      } else if (c.includes('item number') || c.includes('item no') || c.includes('sku') || c.includes('品番') || c.includes('商品コード')) {
        itemNoCol = idx;
      } else if (c.includes('packaging items') || c.includes('packaging') || c.includes('product name') || c.includes('product') || c.includes('品名') || c.includes('製剤名') || c.includes('製剤') || c.includes('商品名') || c.includes('商品') || c.includes('description') || (c.includes('item') && !c.includes('number') && !c.includes('no') && !c.includes('code') && !c.includes('sku') && !c.includes('count'))) {
        productCol = idx;
      } else if (c.includes('quantity') || c.includes('qty') || c.includes('個数') || c.includes('数量') || c.includes('本数') || c.includes('箱数')) {
        qtyCol = idx;
      } else if (c.includes('tracking number') || c.includes('tracking no') || c.includes('tracking') || c.includes('追跡番号') || c.includes('送り状') || c.includes('伝票番号') || c.includes('問合せ番号') || c.includes('お問合せ番号')) {
        trackingCol = idx;
      }
    });
  }

  // Override if manually specified
  if (columnMappingOverride?.productCol !== undefined) productCol = columnMappingOverride.productCol;
  if (columnMappingOverride?.qtyCol !== undefined) qtyCol = columnMappingOverride.qtyCol;

  // Group rows into clinics
  const allocations: ParsedClinicAllocation[] = [];
  let currentAlloc: ParsedClinicAllocation | null = null;
  let clinicCounter = 0;

  const dateStr = (new Date()).toISOString().slice(2, 10).replace(/-/g, ''); // YYMMDD
  const basePrefix = customInvoicePrefix !== undefined ? customInvoicePrefix : (settings?.prefix || 'INV-');

  for (let r = startRowIdx; r < rawRows.length; r++) {
    const row = rawRows[r];
    if (row.length === 0) continue;

    const colAVal = (row[clinicCol] || '').trim();
    const colBVal = (row[recipientCol] || '').trim();
    const colCVal = invoiceCol >= 0 && invoiceCol < row.length ? (row[invoiceCol] || '').trim() : '';
    const colTrackingVal = trackingCol >= 0 && trackingCol < row.length ? (row[trackingCol] || '').trim() : '';
    const colProductVal = (row[productCol] || '').trim();
    const colQtyStr = (row[qtyCol] || '').trim();
    const colItemNoVal = itemNoCol >= 0 && itemNoCol < row.length ? (row[itemNoCol] || '').trim() : '';

    // Check if this row is an informational header repeated or blank row
    if (colAVal.toLowerCase().includes('company name') || (colAVal === '' && colProductVal === '')) {
      continue;
    }

    // New Clinic Row detected
    if (colAVal !== '') {
      clinicCounter++;
      const matched = findMatchingClinic(colAVal, dbClinics);
      const clinicObj = matched.clinic;
      const clinicValidation = validateClinicInvoiceCompleteness(clinicObj);

      // Rule: If CSV contains a genuine alphanumeric invoice number, reflect it!
      // If it contains Japanese characters or invalid format, reject it and generate standard sequential number.
      const paddedNum = String(clinicCounter).padStart(3, '0');
      const defaultGeneratedInvoiceNo = `${basePrefix}${dateStr}-${paddedNum}`;
      
      const isColValidInvoiceNo = Boolean(invoiceCol >= 0 && colCVal && isValidInvoiceNumberString(colCVal) && !isDateOnlyValue(colCVal));
      const hasCsvInvoiceNo = isColValidInvoiceNo;
      const effectiveInvoiceNo = hasCsvInvoiceNo ? colCVal.trim() : defaultGeneratedInvoiceNo;

      // Rule: Recipient is pulled strictly from DB (CSV Column B is ignored, strictly WITHOUT "Dr." prefix)
      const rawDocEn = clinicObj?.doctorNameEn || '';
      const docEn = rawDocEn.replace(/^Dr\.?\s*/i, '').trim();
      const docJa = clinicObj?.doctorName || clinicObj?.contactPerson || '';

      currentAlloc = {
        id: `alloc_${clinicCounter}_${Date.now()}_${Math.random().toString(36).substr(2, 5)}`,
        clinicNameCsv: colAVal,
        matchedClinic: clinicObj,
        isDbMatched: matched.source === 'FIRESTORE',
        dbLookupSource: matched.source,
        doctorNameEnFromDb: docEn,
        doctorNameJaFromDb: docJa,
        csvIgnoredRecipient: colBVal,
        systemGeneratedInvoiceNo: effectiveInvoiceNo,
        csvIgnoredInvoiceNo: isColValidInvoiceNo ? colCVal : '',
        isInvoiceNoFromCsv: hasCsvInvoiceNo,
        trackingNo: colTrackingVal,
        clinicValidation,
        items: [],
        totalQty: 0,
        totalAmount: 0,
        totalWeight: 0,
        isValid: true,
        warnings: []
      };

      // If the CSV column contained text but it wasn't a valid invoice number (e.g. Japanese text/clinic memo):
      if (invoiceCol >= 0 && colCVal && !isColValidInvoiceNo) {
        currentAlloc.warnings.push(`CSVインボイス番号列「${colCVal}」に無効文字（日本語等）が含まれるため、国際仕様の通番連番（${defaultGeneratedInvoiceNo}）を割り当てました。`);
      }

      if (matched.source === 'UNMATCHED') {
        currentAlloc.warnings.push(`クリニック「${colAVal}」がデータベースに未登録です。`);
      } else if (matched.source === 'MASTER_PRESET') {
        currentAlloc.warnings.push(`マスタープリセットから自動補完しました（未確定）。`);
      }

      if (clinicValidation.isIncomplete) {
        currentAlloc.warnings.push(`【データ不十分】必須項目未入力: ${clinicValidation.missingFieldLabels.join('、')}`);
      }

      allocations.push(currentAlloc);
    } else if (currentAlloc) {
      // Continuation row for the same clinic:
      // If previous row had no invoice number and this row does (and it's valid alphanumeric):
      if (!currentAlloc.isInvoiceNoFromCsv && colCVal && isValidInvoiceNumberString(colCVal)) {
        currentAlloc.systemGeneratedInvoiceNo = colCVal;
        currentAlloc.csvIgnoredInvoiceNo = colCVal;
        currentAlloc.isInvoiceNoFromCsv = true;
      }
      if (!currentAlloc.trackingNo && colTrackingVal) {
        currentAlloc.trackingNo = colTrackingVal;
      }
    }

    // Process Product Item (either on the clinic row or continuation rows)
    if (currentAlloc && colProductVal !== '') {
      const rawQty = parseInt(colQtyStr.replace(/[^\d]/g, ''), 10) || 1;
      const matchedProd = findMatchingProduct(colProductVal, dbProducts);
      const prodObj = matchedProd.product;

      // 価格はDB（dbProducts）のみを参照。未登録製剤やプリセットからの架空単価（5,000円等）は一切使用しない
      let unitPrice = 0;
      if (prodObj) {
        if (typeof prodObj.invoicePrice === 'number' && !isNaN(prodObj.invoicePrice)) {
          unitPrice = prodObj.invoicePrice;
        } else if (typeof prodObj.purchasePrice === 'number' && !isNaN(prodObj.purchasePrice)) {
          unitPrice = prodObj.purchasePrice;
        }
      }
      const unitWeight = prodObj ? (prodObj.weight || 0.04) : 0.04;
      const sku = colItemNoVal ? colItemNoVal : (prodObj ? prodObj.sku : `SKU-${normalizeStr(colProductVal).substring(0, 8).toUpperCase()}`);
      const nameEn = prodObj ? prodObj.nameEn : colProductVal;
      const nameJa = prodObj ? prodObj.nameJa : colProductVal;
      const unit = prodObj ? (prodObj.unit || 'vials') : 'vials';
      const hsCode = prodObj ? (prodObj.hsCode || '3004.90.9990') : '3004.90.9990';
      const origin = prodObj ? (prodObj.countryOfOrigin || 'South Korea') : 'South Korea';

      const lineAmount = rawQty * unitPrice;
      const lineWeight = rawQty * unitWeight;

      currentAlloc.items.push({
        id: `item_${currentAlloc.items.length + 1}_${Math.random().toString(36).substr(2, 5)}`,
        productNameCsv: colProductVal,
        matchedProduct: prodObj,
        isProductDbMatched: matchedProd.source === 'FIRESTORE',
        sku,
        nameEn,
        nameJa,
        qty: rawQty,
        unit,
        unitPrice,
        amount: lineAmount,
        weight: unitWeight,
        totalWeight: lineWeight,
        hsCode,
        countryOfOrigin: origin
      });

      currentAlloc.totalQty += rawQty;
      currentAlloc.totalAmount += lineAmount;
      currentAlloc.totalWeight = parseFloat((currentAlloc.totalWeight + lineWeight).toFixed(3));

      if (matchedProd.source === 'UNMATCHED' || !prodObj) {
        currentAlloc.warnings.push(`製剤「${colProductVal}」はデータベース未登録のため単価が取得できません（0円）。製剤マスタで登録してください。`);
      } else if (unitPrice === 0) {
        currentAlloc.warnings.push(`製剤「${prodObj.nameJa || prodObj.nameEn}」のDBインボイス単価が0円として設定されています。`);
      }
    }
  }

  // Summary calculations
  let totalItemsCount = 0;
  let totalQuantity = 0;
  let totalAmount = 0;
  let unmatchedClinicsCount = 0;
  let incompleteClinicsCount = 0;
  let unmatchedProductsCount = 0;

  // Resequence and resolve invoice numbers with zero collision guarantee for the target date
  const effectiveDate = targetShippingDate || todayLocal();
  const resolvedMap = resolveBatchInvoiceNumbers(
    allocations.map(a => ({
      id: a.id,
      csvInvoiceNo: (a.isInvoiceNoFromCsv && isValidInvoiceNumberString(a.csvIgnoredInvoiceNo)) ? a.csvIgnoredInvoiceNo : undefined,
      // 自動採番の仮番号（本日のUTC日付）は引き継がず、指定のインボイス日付で採番し直す
      existingInvoiceNo: undefined
    })),
    effectiveDate,
    existingShipments || [],
    settings,
    true,
    customInvoicePrefix,
    customStartSeq
  );

  allocations.forEach(a => {
    const res = resolvedMap.get(a.id);
    if (res) {
      a.systemGeneratedInvoiceNo = res.invoiceNo;
      a.isInvoiceNoFromCsv = res.isFromCsv;
      a.isCollisionAvoided = res.isCollisionAvoided;
      a.sequenceNumber = res.sequenceNumber;
      if (res.isCollisionAvoided) {
        a.warnings.push(`本日（${effectiveDate}）のインボイス通番重複を自動回避し、最新連番（#${String(res.sequenceNumber).padStart(3, '0')}）を割り当てました。`);
      }
    }
  });

  allocations.forEach(alloc => {
    totalItemsCount += alloc.items.length;
    totalQuantity += alloc.totalQty;
    totalAmount += alloc.totalAmount;

    if (!alloc.isDbMatched) unmatchedClinicsCount++;
    if (alloc.clinicValidation.isIncomplete) incompleteClinicsCount++;
    alloc.items.forEach(it => {
      if (!it.isProductDbMatched) unmatchedProductsCount++;
    });
  });

  return {
    allocations,
    totalClinics: allocations.length,
    totalShipments: allocations.length,
    totalItemsCount,
    totalQuantity,
    totalAmount,
    unmatchedClinicsCount,
    incompleteClinicsCount,
    unmatchedProductsCount,
    detectedColumns: { clinicCol, recipientCol, invoiceCol, productCol, qtyCol },
    warnings
  };
}

/**
 * Re-sequences allocations for a new target shipping date, ensuring sequential numbering
 * and preventing any collision with existing shipments in the database.
 */
export function resequenceAllocationsForDate(
  allocations: ParsedClinicAllocation[],
  targetShippingDate: string,
  existingShipments: Shipment[] = [],
  settings?: SystemSettings,
  customInvoicePrefix?: string,
  customStartSeq?: number
): ParsedClinicAllocation[] {
  const resolvedMap = resolveBatchInvoiceNumbers(
    allocations.map(a => ({
      id: a.id,
      csvInvoiceNo: (a.isInvoiceNoFromCsv && !a.isCollisionAvoided && isValidInvoiceNumberString(a.csvIgnoredInvoiceNo)) ? a.csvIgnoredInvoiceNo : undefined,
      // CSVの番号や手入力した番号だけを残す。自動採番した番号は新しい日付で採番し直す
      existingInvoiceNo: (a.isInvoiceNoFromCsv && isValidInvoiceNumberString(a.systemGeneratedInvoiceNo)) ? a.systemGeneratedInvoiceNo : undefined
    })),
    targetShippingDate,
    existingShipments,
    settings,
    true,
    customInvoicePrefix,
    customStartSeq
  );

  return allocations.map(a => {
    const res = resolvedMap.get(a.id);
    if (!res) return a;
    
    // Clean previous collision warning if any
    const cleanWarnings = a.warnings.filter(w => !w.includes('インボイス通番重複を自動回避'));
    if (res.isCollisionAvoided) {
      cleanWarnings.push(`本日（${targetShippingDate}）のインボイス通番重複を自動回避し、最新連番（#${String(res.sequenceNumber).padStart(3, '0')}）を割り当てました。`);
    }

    return {
      ...a,
      systemGeneratedInvoiceNo: res.invoiceNo,
      isInvoiceNoFromCsv: res.isFromCsv,
      isCollisionAvoided: res.isCollisionAvoided,
      sequenceNumber: res.sequenceNumber,
      warnings: cleanWarnings
    };
  });
}

/**
 * Convert parsed allocations into complete Shipment records ready for PDF generation & Firestore saving
 */
export function convertAllocationsToShipments(
  allocations: ParsedClinicAllocation[],
  defaultWarehouse: Warehouse,
  settings: SystemSettings,
  shippingDate?: string,
  currency: 'JPY' | 'USD' | 'KRW' | 'EUR' = 'JPY'
): Shipment[] {
  const targetDate = shippingDate || todayLocal();

  return allocations.map(alloc => {
    const clinicSnapshot: Partial<Clinic> = alloc.matchedClinic ? {
      ...alloc.matchedClinic,
      sequenceNo: alloc.matchedClinic.sequenceNo !== undefined ? alloc.matchedClinic.sequenceNo : alloc.sequenceNumber,
      name: alloc.matchedClinic.name || alloc.clinicNameCsv,
      nameEn: alloc.matchedClinic.nameEn || '',
      doctorName: alloc.doctorNameJaFromDb || alloc.matchedClinic.doctorName || '',
      doctorNameEn: alloc.doctorNameEnFromDb || alloc.matchedClinic.doctorNameEn || '',
      phone: alloc.matchedClinic.phone || '',
      addressEn: alloc.matchedClinic.addressEn || '',
    } : {
      sequenceNo: alloc.sequenceNumber,
      name: alloc.clinicNameCsv,
      nameEn: '',
      doctorName: alloc.doctorNameJaFromDb || '',
      doctorNameEn: alloc.doctorNameEnFromDb || '',
      address: '',
      addressEn: '',
      phone: '',
      zip: ''
    };

    const items: ShipmentItem[] = alloc.items.map(it => ({
      productId: it.matchedProduct?.id || `prd_${it.sku}`,
      sku: it.sku,
      nameEn: it.nameEn,
      nameJa: it.nameJa,
      lotNo: it.matchedProduct?.lotNo || 'LOT-260901',
      expiryDate: it.matchedProduct?.expiryDate || '2028-12-31',
      qty: it.qty,
      unit: it.unit,
      unitPrice: it.unitPrice,
      amount: it.amount,
      weight: it.weight,
      totalWeight: it.totalWeight,
      hsCode: it.hsCode,
      countryOfOrigin: it.countryOfOrigin
    }));

    const nowIso = new Date().toISOString();

    return {
      id: `shipment_${alloc.systemGeneratedInvoiceNo}_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
      invoiceNo: alloc.systemGeneratedInvoiceNo,
      date: targetDate,
      warehouseId: defaultWarehouse.id,
      warehouseSnapshot: defaultWarehouse,
      clinicId: alloc.matchedClinic?.id || alloc.id,
      clinicSnapshot,
      currency,
      courier: 'EMS / DHL Express',
      trackingNo: alloc.trackingNo || '',
      shippingCost: 0,
      insurance: 0,
      otherCharges: 0,
      notes: `CSV一括インボイス作成 (原データクリニック名: ${alloc.clinicNameCsv})`,
      items,
      totalQty: alloc.totalQty,
      totalWeight: alloc.totalWeight,
      totalItemsAmount: alloc.totalAmount,
      totalInvoiceAmount: alloc.totalAmount,
      status: 'CONFIRMED',
      createdBy: 'system',
      createdByName: 'システム自動インポート',
      updatedBy: 'system',
      updatedByName: 'システム自動インポート',
      createdAt: nowIso,
      updatedAt: nowIso,
      history: [
        {
          date: nowIso,
          user: 'システム',
          action: 'CREATED_FROM_CSV',
          detail: `CSV出荷資料からインボイス自動生成 (${alloc.items.length}品目, 合計${alloc.totalQty}点)`
        }
      ]
    };
  });
}
