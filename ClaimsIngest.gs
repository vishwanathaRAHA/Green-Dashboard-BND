// ============================================================================
// ClaimsIngest.gs - turns a raw TPA / insurer claims file into the standard
// claims template that the dashboards already understand.
//
// Section 1 (pure functions, no Google services): detection, cleaning, status
//   rules, duplicates, validation, report. Tested outside Apps Script.
// Section 2 (Google glue): reading the file, ICD dictionary sheet, backup,
//   load log, failure e-mail, and the hook used by uploadFile().
//
// Sources built so far: Go Digit, Niva Bupa, SBI, Medi Assist.
// More sources are added by adding an entry to ING_SOURCES (no other code).
// ============================================================================

const ING_ALERT_EMAIL = 'vishwanatha@rahainsure.com';

// Standard template: the 18 existing columns (same order) + 4 trace columns
const ING_HEADERS = [
  'EMP_CODE', 'SI', 'Rltn', 'Claims', 'ICD', 'HSP', 'Category', 'Claimed_Amount', 'Paid', 'OS',
  'Total_amount', 'Denied Reason', 'Name', 'ClaimID', 'Claim Received Date', 'Age', 'Gender',
  'Policy Number', 'Source', 'Policy Period', 'Claim Status Raw', 'Source Row'
];

const ING_SETTLED = 'Settled', ING_PROCESS = 'In Process', ING_DENIED = 'Denied';

const ING_CHAPTERS = [
  'Certain infectious and parasitic diseases',
  'Neoplasms',
  'Diseases of the blood and blood-forming organs and certain disorders involving the immune mechanism',
  'Endocrine, nutritional and metabolic diseases',
  'Mental and behavioural disorders',
  'Diseases of the nervous system',
  'Diseases of the eye and adnexa',
  'Diseases of the ear and mastoid process',
  'Diseases of the circulatory system',
  'Diseases of the respiratory system',
  'Diseases of the digestive system',
  'Diseases of the skin and subcutaneous tissue',
  'Diseases of the musculoskeletal system and connective tissue',
  'Diseases of the genitourinary system',
  'Pregnancy, childbirth and the puerperium',
  'Certain conditions originating in the perinatal period',
  'Congenital malformations, deformations and chromosomal abnormalities',
  'Symptoms, signs and abnormal clinical and laboratory findings, not elsewhere classified',
  'Injury, poisoning and certain other consequences of external causes',
  'External causes of morbidity and mortality',
  'Factors influencing health status and contact with health services'
];
const ING_EXTRA_DISEASES = ['Cesarean', 'Normal Delivery', 'OPD'];
const ING_OTHERS = 'Others';
const ING_TO_REVIEW = 'To review';

// Seed dictionary: raw value (normalised) -> standard disease. These are the
// TPA-specific group names seen so far. Judgement calls are marked (review).
const ING_SEED_ALIASES = [
  ['CAESAREAN SECTION', 'Cesarean'],
  ['Cesarean', 'Cesarean'],
  ['NORMAL DELIVERY', 'Normal Delivery'],
  ['DISORDERS OF THE KIDNEY', 'Diseases of the genitourinary system'],
  ['DISORDERS OF THE GENITOURINARY SYSTEM', 'Diseases of the genitourinary system'],
  ['GYNECOLOGICAL DISORDERS', 'Diseases of the genitourinary system'],
  ['INFECTIOUS DISEASES (BACTERIAL / VIRAL / Others)', 'Certain infectious and parasitic diseases'],
  ['CARDIAC DISORDERS', 'Diseases of the circulatory system'],
  ['DISORDERS OF BLOOD VESSELS', 'Diseases of the circulatory system'],
  ['DISORDERS OF THE GASTROINTESTINAL SYSTEM', 'Diseases of the digestive system'],
  ['INJURIES / FRACTURES / DISLOCATIONS', 'Injury, poisoning and certain other consequences of external causes'],
  ['NEONATAL DISORDERS', 'Certain conditions originating in the perinatal period'],
  ['DISORDERS OF THE EAR', 'Diseases of the ear and mastoid process'],
  ['CANCER', 'Neoplasms'],
  ['CATARACT', 'Diseases of the eye and adnexa'],
  ['OTHER EYE DISORDERS', 'Diseases of the eye and adnexa'],
  ['DISORDERS OF THE RESPIRATORY SYSTEM', 'Diseases of the respiratory system'],
  ['SKIN DISORDERS', 'Diseases of the skin and subcutaneous tissue'],
  ['NEUROLOGICAL & CEREBROVASCULAR DISORDERS', 'Diseases of the nervous system'],   // review: stroke is circulatory
  ['MATERNITY RELATED DISORDERS', 'Pregnancy, childbirth and the puerperium'],
  ['CONGENITAL DISORDERS', 'Congenital malformations, deformations and chromosomal abnormalities'],
  ['DISORDERS OF THE MUSCULOSKELTAL SYSTEM', 'Diseases of the musculoskeletal system and connective tissue'],
  ['Others', 'Others'],
  ['-', 'Others']
];

// ---- source definitions ----------------------------------------------------
// status.map keys are matched ignoring case and extra spaces.
// cols.X lists header names to try, first one found in the file is used.
const ING_SOURCES = {
  digit: {
    label: 'Go Digit',
    cols: {
      EMP_CODE: ['employee_code'], SI: ['base_sum_insured'], Rltn: ['relationship_with_proposer'],
      Claims: ['claim_type'], ICD: ['icd_group'], ICDCODE: ['icd_code'], HSP: ['hospital_name'],
      Claimed: ['claimed_amount'], Total: ['incurred_amount'],
      Denied: ['decline_reason', 'denial_reason'], Name: ['insured_person'], ClaimID: ['claim_no'],
      Date: ['intimation_date'], Age: ['entry_age'], Gender: ['gender'], Policy: ['master_policy_number'],
      PeriodFrom: ['risk_inc_date'], PeriodTo: ['risk_exp_date']
    },
    status: { cols: ['claim_status'], map: { 'REJECTED': ING_DENIED, 'PAID': ING_SETTLED, 'OUTSTANDING': ING_PROCESS } },
    opd: { col: 'loss_type', equals: ['outpatient treatment'] },
    notes: { zeroClaimedWarn: true }
  },
  niva: {
    label: 'Niva Bupa',
    cols: {
      EMP_CODE: ['EMP_CODE'], SI: ['Sum Insured'], Rltn: ['Relationship'], Claims: ['Claim Type2', 'Claim Type'],
      ICD: ['Disease Category'], ICDCODE: ['ICD Code'], HSP: ['provider_name'],
      Claimed: ['Claimed Amount'], Total: ['Approved Amount'], Denied: ['Rejection Reasons'],
      Name: ['Member Name'], ClaimID: ['Claim Id'], Date: ['Claim Reported Date'], Age: ['Age (Yrs)'],
      Gender: ['Gender'], Policy: ['POLICY NO'], PeriodFrom: ['Policy Effective Date'], PeriodTo: ['Policy End Date']
    },
    status: { cols: ['Interim Status', 'status1'], map: {
      'Paid': ING_SETTLED, 'CLAIMS APPROVED': ING_SETTLED, 'IssuePayment': ING_PROCESS, 'WIP': ING_PROCESS, 'Denied': ING_DENIED } }
  },
  sbi: {
    label: 'SBI General',
    cols: {
      EMP_CODE: ['Employee code'], SI: ['Sum Insured'], Rltn: ['Relationship'], Claims: ['Claim Type'],
      ICD: ['Diagnosis Group'], HSP: ['Providername'], Claimed: ['Claimamount'], Total: ['Incurred Amount'],
      Denied: [], Name: ['Patient Name'], ClaimID: ['Claim No'], Date: ['Claimcreateddatetime'],
      Age: ['Age'], Gender: ['Gender'], Policy: ['PolicyNo', 'MasterPolicyNo']
    },
    status: { cols: ['External Status'], map: {
      'Claim Repudiated': ING_DENIED, 'Payment failed': ING_DENIED,
      'Pending claim adjudication': ING_PROCESS, 'Information / query pending from customer -1': ING_PROCESS,
      'Information / query pending from customer -2': ING_PROCESS, 'Claim document awaited': ING_PROCESS,
      'Claim Paid': ING_SETTLED } }
  },
  medi: {
    label: 'Medi Assist',
    cols: {
      EMP_CODE: ['Pribenef_Employee_Code'], SI: ['Pribenef_Floater_Sum'], Rltn: ['Benef_Relation'],
      Claims: ['Claim_Type'], ICD: ['Primary_Icd_Group'], HSP: ['Hospital_Name'],
      Claimed: ['Claim_Amount'], Total: ['Incurred_Amount'], Denied: ['Denial_Description'],
      Name: ['Benef_Name'], ClaimID: ['Claim_Id'], Date: ['Claim_Received_Date'], Age: ['Benef_Age'],
      Gender: ['Benef_Gender'], Policy: ['Policy_No']
    },
    status: { cols: ['Claim_Stage'], map: {
      'Settled': ING_SETTLED, 'In Process': ING_PROCESS, 'Processed': ING_PROCESS, 'Denied': ING_DENIED } },
    opd: { hospitalEquals: ['opd'] }
  }
};

// ---- small helpers ---------------------------------------------------------

function ingNorm_(v) { return String(v === null || v === undefined ? '' : v).toLowerCase().replace(/[^a-z0-9]/g, ''); }

function ingKey_(v) { return String(v === null || v === undefined ? '' : v).toLowerCase().replace(/\s+/g, ' ').trim(); }

// trims, removes hidden spaces and prefixes such as ` ' $ and the text "NA"
function ingText_(v) {
  if (v === null || v === undefined) return '';
  if (v instanceof Date) return '';
  let s = String(v).replace(/[\u00a0\u200b]/g, ' ').trim();
  s = s.replace(/^[`'$]+/, '').trim();
  if (/^(na|n\/a|null|none|nil)$/i.test(s)) return '';
  return s;
}

function ingCode_(v) {
  let s = ingText_(v);
  if (/^\d+\.0+$/.test(s)) s = s.replace(/\.0+$/, '');
  return s;
}

function ingNum_(v) {
  if (typeof v === 'number') return isFinite(v) ? v : 0;
  const s = ingText_(v).replace(/,/g, '').replace(/[^0-9.\-]/g, '');
  if (!s || s === '-' || s === '.') return 0;
  const n = parseFloat(s);
  return isNaN(n) ? 0 : n;
}

const ING_MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };

function ingMakeDate_(y, m, d) {
  if (y < 100) y += 2000;
  if (y < 1990 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return null;
  if (y === 1970 && m === 1 && d === 1) return null;   // placeholder date used by some TPAs
  const dt = new Date(y, m - 1, d);
  return (dt.getMonth() === m - 1) ? dt : null;
}

// returns a Date or null
function ingDate_(v) {
  if (v === null || v === undefined || v === '') return null;
  if (v instanceof Date) {
    if (isNaN(v.getTime())) return null;
    return ingMakeDate_(v.getFullYear(), v.getMonth() + 1, v.getDate());
  }
  if (typeof v === 'number') {
    if (v > 20000 && v < 80000) { const ms = Math.round((v - 25569) * 86400000); const u = new Date(ms); return ingMakeDate_(u.getUTCFullYear(), u.getUTCMonth() + 1, u.getUTCDate()); }
    return null;
  }
  const s = ingText_(v);
  if (!s) return null;
  let m;
  if ((m = s.match(/^(\d{4})[-\/](\d{1,2})[-\/](\d{1,2})/))) return ingMakeDate_(+m[1], +m[2], +m[3]);
  if ((m = s.match(/^(\d{1,2})[-\/ ]([A-Za-z]{3})[a-z]*[-\/ ,]*(\d{2,4})/))) {
    const mon = ING_MONTHS[m[2].toLowerCase()]; return mon ? ingMakeDate_(+m[3], mon, +m[1]) : null;
  }
  if ((m = s.match(/^(\d{1,2})[-\/.](\d{1,2})[-\/.](\d{2,4})/))) return ingMakeDate_(+m[3], +m[2], +m[1]);   // day first
  return null;
}

function ingInr_(n) {
  let s = String(Math.round(n)), neg = '';
  if (s[0] === '-') { neg = '-'; s = s.slice(1); }
  if (s.length > 3) { const last = s.slice(-3); let rest = s.slice(0, -3); rest = rest.replace(/\B(?=(\d{2})+(?!\d))/g, ','); s = rest + ',' + last; }
  return neg + s;
}

function ingDateText_(d) {
  if (!d) return '';
  const p = n => (n < 10 ? '0' : '') + n;
  return p(d.getDate()) + '/' + p(d.getMonth() + 1) + '/' + d.getFullYear();
}

function ingRelation_(v) {
  const s = ingKey_(v).replace(/[^a-z ]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!s) return 'Others';
  const compact = s.replace(/ /g, '');
  if (/(inlaw|^fil$|^mil$)/.test(compact) || /\blaw\b/.test(s)) {
    if (/father|^fil$/.test(s)) return 'Father-in-law';
    if (/mother|^mil$/.test(s)) return 'Mother-in-law';
    return 'Others';
  }
  if (/\b(self|employee|emp|principal|primary|member|main|proposer|insured)\b/.test(s)) return 'Employee';
  if (/\b(spouse|wife|husband|partner)\b/.test(s)) return 'Spouse';
  if (/\b(son|boy)\b/.test(s)) return 'Son';
  if (/\b(daughter|girl)\b/.test(s)) return 'Daughter';
  if (/\b(father|dad|papa)\b/.test(s)) return 'Father';
  if (/\b(mother|mom|mummy)\b/.test(s)) return 'Mother';
  return 'Others';
}

function ingGender_(v) {
  const s = ingKey_(v);
  if (!s) return '';
  if (s[0] === 'm') return 'Male';
  if (s[0] === 'f') return 'Female';
  return 'Other';
}

function ingClaimType_(v) {
  const s = ingKey_(v);
  if (!s) return '';
  if (s.indexOf('cashless') >= 0) return 'Cashless';
  if (s.indexOf('reimb') >= 0) return 'Reimbursement';
  if (s.indexOf('opd') >= 0 || s.indexOf('outpatient') >= 0) return 'OPD';
  return '';
}

// ICD-10 code (for example K35.8) -> chapter name, or '' when it is not a code
function ingChapterFromCode_(code) {
  const c = ingText_(code).toUpperCase().replace(/\s+/g, '');
  const m = c.match(/^([A-Z])(\d{2})/);
  if (!m) return '';
  const L = m[1], n = parseInt(m[2], 10), C = ING_CHAPTERS;
  if (L === 'A' || L === 'B') return C[0];
  if (L === 'C') return C[1];
  if (L === 'D') return n <= 48 ? C[1] : C[2];
  if (L === 'E') return C[3];
  if (L === 'F') return C[4];
  if (L === 'G') return C[5];
  if (L === 'H') return n <= 59 ? C[6] : C[7];
  if (L === 'I') return C[8];
  if (L === 'J') return C[9];
  if (L === 'K') return C[10];
  if (L === 'L') return C[11];
  if (L === 'M') return C[12];
  if (L === 'N') return C[13];
  if (L === 'O') return C[14];
  if (L === 'P') return C[15];
  if (L === 'Q') return C[16];
  if (L === 'R') return C[17];
  if (L === 'S' || L === 'T') return C[18];
  if (L === 'V' || L === 'W' || L === 'X' || L === 'Y') return C[19];
  if (L === 'Z') return C[20];
  return '';
}

// built-in dictionary: chapters, extra diseases and the seed aliases
function ingBaseDictionary_() {
  const d = {};
  ING_CHAPTERS.concat(ING_EXTRA_DISEASES, [ING_OTHERS]).forEach(n => { d[ingNorm_(n)] = n; });
  ING_SEED_ALIASES.forEach(a => { d[ingNorm_(a[0])] = a[1]; });
  return d;
}

// ---- detection -------------------------------------------------------------

// header list + column list -> index of the first matching header, or -1
function ingFindCol_(headerNorms, names) {
  for (let i = 0; i < names.length; i++) {
    const ix = headerNorms.indexOf(ingNorm_(names[i]));
    if (ix >= 0) return ix;
  }
  return -1;
}

const ING_REQUIRED = ['EMP_CODE', 'Claimed', 'Total', 'Policy'];

function ingResolveColumns_(src, headers) {
  const hn = headers.map(ingNorm_);
  const idx = {};
  let found = 0, total = 0;
  Object.keys(src.cols).forEach(k => {
    total++;
    idx[k] = ingFindCol_(hn, src.cols[k]);
    if (idx[k] >= 0) found++;
  });
  idx._status = ingFindCol_(hn, src.status.cols);
  idx._all = hn;
  return { idx: idx, found: found + (idx._status >= 0 ? 1 : 0), total: total + 1 };
}

// picks the table (sheet) and source that match the headers
function ingDetect_(tables, forceKey) {
  const keys = forceKey ? [forceKey] : Object.keys(ING_SOURCES);
  let best = null, ties = [];
  tables.forEach(t => {
    keys.forEach(k => {
      const r = ingResolveColumns_(ING_SOURCES[k], t.headers);
      const ok = ING_REQUIRED.every(f => r.idx[f] >= 0) && r.idx._status >= 0;
      if (!ok) return;
      if (!best || r.found > best.found) { best = { key: k, table: t, res: r, found: r.found }; ties = [k]; }
      else if (r.found === best.found && k !== best.key) ties.push(k);
    });
  });
  if (best && ties.length > 1) return { error: 'The file matches more than one source (' + ties.map(k => ING_SOURCES[k].label).join(', ') + '). Please choose the source manually.' };
  return best ? { key: best.key, table: best.table, res: best.res } : { error: null };
}

function ingMissingForReport_(tables) {
  const names = Object.keys(ING_SOURCES).map(k => ING_SOURCES[k].label).join(', ');
  const hdrs = tables.length ? tables[0].headers.filter(h => String(h).trim()).slice(0, 12).join(', ') : '';
  return 'This file was not recognised as one of the supported sources (' + names + '). First headers found: ' + hdrs + '. ' +
    'If this is a new TPA, or the TPA changed its column names, the mapping needs updating.';
}

// ---- status ----------------------------------------------------------------

function ingStatusMap_(src) {
  const m = {};
  Object.keys(src.status.map).forEach(k => { m[ingKey_(k)] = src.status.map[k]; });
  return m;
}

// ---- main standardiser -----------------------------------------------------
// tables: [{ name, headers: [], rows: [[]] }]
// opts: { dict: {normRaw: standard}, policyNumbers: [], source: 'digit' (optional) }
function ingStandardise_(tables, opts) {
  opts = opts || {};
  const det = ingDetect_(tables.filter(t => t.headers && t.headers.length), opts.source);
  if (!det.key) return { ok: false, error: det.error || ingMissingForReport_(tables) };

  const src = ING_SOURCES[det.key], idx = det.res.idx, rows = det.table.rows;
  const dict = Object.assign(ingBaseDictionary_(), opts.dict || {});
  const statusMap = ingStatusMap_(src);
  const warnings = [], infos = [];
  const unknownStatuses = {}, newDiseases = {};
  const cnt = { blankEmp: 0, blankRel: 0, badDate: 0, incGtClaimed: 0, claimedZero: 0, deniedWithAmt: 0, noDisease: 0, noClaimType: 0 };
  let deniedAmt = 0;

  const cell = (row, key) => (idx[key] >= 0 ? row[idx[key]] : '');

  const out = [];
  let inFile = 0;
  rows.forEach((row, i) => {
    if (!row || row.every(c => c === '' || c === null || c === undefined || String(c).trim() === '')) return;
    inFile++;
    const r = {};
    ING_HEADERS.forEach(h => { r[h] = ''; });

    r.EMP_CODE = ingCode_(cell(row, 'EMP_CODE'));
    r.SI = ingNum_(cell(row, 'SI'));
    r.Rltn = ingRelation_(cell(row, 'Rltn'));
    r.HSP = ingText_(cell(row, 'HSP'));
    r.Name = ingText_(cell(row, 'Name'));
    r.ClaimID = ingCode_(cell(row, 'ClaimID'));
    r.Age = (function () { const a = ingNum_(cell(row, 'Age')); return a > 0 && a < 120 ? a : ''; })();
    r.Gender = ingGender_(cell(row, 'Gender'));
    r['Policy Number'] = ingCode_(cell(row, 'Policy'));
    r.Source = src.label;
    r['Source Row'] = i + 2;

    // dates
    const dt = ingDate_(cell(row, 'Date'));
    r['Claim Received Date'] = dt || '';
    if (!dt) cnt.badDate++;
    if (src.cols.PeriodFrom && idx.PeriodFrom >= 0 && idx.PeriodTo >= 0) {
      const a = ingDate_(cell(row, 'PeriodFrom')), b = ingDate_(cell(row, 'PeriodTo'));
      if (a && b) r['Policy Period'] = ingDateText_(a) + ' - ' + ingDateText_(b);
    }

    // status
    const rawStatus = ingText_(row[idx._status]);
    r['Claim Status Raw'] = rawStatus;
    let cat = statusMap[ingKey_(rawStatus)];
    if (!cat) {
      cat = ING_PROCESS;
      const k = rawStatus || '(blank)';
      unknownStatuses[k] = (unknownStatuses[k] || 0) + 1;
    }
    r.Category = cat;

    // amounts: paid / outstanding follow the category
    const claimed = ingNum_(cell(row, 'Claimed'));
    const total = ingNum_(cell(row, 'Total'));
    r.Claimed_Amount = claimed;
    if (cat === ING_SETTLED) { r.Paid = total; r.OS = 0; r.Total_amount = total; }
    else if (cat === ING_PROCESS) { r.Paid = 0; r.OS = total; r.Total_amount = total; }
    else { r.Paid = 0; r.OS = 0; r.Total_amount = 0; if (total > 0) { cnt.deniedWithAmt++; deniedAmt += total; } }
    if (total > claimed && claimed > 0) cnt.incGtClaimed++;
    if (claimed === 0) cnt.claimedZero++;

    // claim type (OPD is a claim type and a disease)
    let ct = ingClaimType_(cell(row, 'Claims'));
    let isOpd = false;
    if (src.opd) {
      if (src.opd.col) {
        const ix = ingFindCol_(idx._all, [src.opd.col]);
        if (ix >= 0 && src.opd.equals.indexOf(ingKey_(row[ix])) >= 0) isOpd = true;
      }
      if (src.opd.hospitalEquals && src.opd.hospitalEquals.indexOf(ingKey_(r.HSP)) >= 0) isOpd = true;
    }
    if (isOpd) ct = 'OPD';
    if (!ct) cnt.noClaimType++;
    r.Claims = ct;

    // disease
    if (isOpd) r.ICD = 'OPD';
    else {
      const raw = ingText_(cell(row, 'ICD'));
      let std = '';
      const nk = ingNorm_(raw);
      if (raw && raw !== '-' && dict[nk]) std = dict[nk];
      if (!std) {
        const fromCode = ingChapterFromCode_(cell(row, 'ICDCODE'));
        if (fromCode) std = fromCode;
      }
      if (!std) {
        if (raw && raw !== '-') { std = ING_TO_REVIEW; newDiseases[raw] = (newDiseases[raw] || 0) + 1; }
        else { std = ING_OTHERS; cnt.noDisease++; }
      }
      r.ICD = std;
    }

    // denied reason only for denied rows
    if (cat === ING_DENIED) {
      const parts = [];
      (src.cols.Denied || []).forEach(n => {
        const ix = ingFindCol_(idx._all, [n]);
        if (ix >= 0) { const t = ingText_(row[ix]); if (t && parts.indexOf(t) < 0) parts.push(t); }
      });
      r['Denied Reason'] = parts.join(' | ');
    }

    if (!r.EMP_CODE) cnt.blankEmp++;
    if (!ingText_(cell(row, 'Rltn'))) cnt.blankRel++;
    out.push(r);
  });

  // exact duplicates: every standardised column the same (the source row number is ignored)
  const seen = {}, kept = [];
  let dupRemoved = 0;
  out.forEach(r => {
    const key = ING_HEADERS.filter(h => h !== 'Source Row').map(h => {
      const v = r[h]; return v instanceof Date ? ingDateText_(v) : String(v);
    }).join('\u0001');
    if (seen[key]) { dupRemoved++; return; }
    seen[key] = true;
    kept.push(r);
  });

  // totals and reconciliation
  const by = {}; [ING_SETTLED, ING_PROCESS, ING_DENIED].forEach(c => { by[c] = { rows: 0, claimed: 0, paid: 0, os: 0 }; });
  kept.forEach(r => { const b = by[r.Category]; b.rows++; b.claimed += r.Claimed_Amount; b.paid += r.Paid; b.os += r.OS; });
  Object.keys(by).forEach(c => { ['claimed', 'paid', 'os'].forEach(f => { by[c][f] = Math.round(by[c][f] * 100) / 100; }); });
  const catRows = by[ING_SETTLED].rows + by[ING_PROCESS].rows + by[ING_DENIED].rows;
  const errors = [];
  if (catRows !== kept.length) errors.push('Reconciliation failed: Settled + In Process + Denied rows (' + catRows + ') do not equal rows loaded (' + kept.length + ').');
  if (inFile === 0) errors.push('The file has no claim rows. Nothing was changed.');

  // policy matching
  const filePolicies = {};
  kept.forEach(r => { if (r['Policy Number']) filePolicies[r['Policy Number']] = (filePolicies[r['Policy Number']] || 0) + 1; });
  let unknownPolicies = [];
  if (opts.policyNumbers && opts.policyNumbers.length) {
    const pn = {}; opts.policyNumbers.forEach(p => { pn[ingNorm_(p)] = true; });
    unknownPolicies = Object.keys(filePolicies).filter(p => !pn[ingNorm_(p)]);
    if (Object.keys(filePolicies).length && unknownPolicies.length === Object.keys(filePolicies).length) {
      errors.push('None of the policy numbers in this file (' + Object.keys(filePolicies).join(', ') + ') match the policies entered for this client (' + opts.policyNumbers.join(', ') + '). Please check the client or the policy numbers.');
    }
  }

  // warnings and info lines
  Object.keys(unknownStatuses).forEach(k => warnings.push('Unknown status "' + k + '" on ' + unknownStatuses[k] + ' row(s): loaded as In Process. Add it to the status mapping if it should be different.'));
  const nd = Object.keys(newDiseases);
  if (nd.length) warnings.push(nd.length + ' disease value(s) not in the dictionary were put under "To review": ' + nd.slice(0, 8).map(k => k + ' (' + newDiseases[k] + ')').join('; ') + (nd.length > 8 ? '...' : ''));
  if (cnt.noDisease) warnings.push(cnt.noDisease + ' claim(s) had no disease given and are shown as "Others".');
  if (cnt.blankEmp) warnings.push(cnt.blankEmp + ' row(s) have a blank employee code.');
  if (cnt.blankRel) warnings.push(cnt.blankRel + ' row(s) have a blank relation (shown as Others).');
  if (cnt.badDate) warnings.push(cnt.badDate + ' row(s) have a blank or unreadable claim date.');
  if (cnt.noClaimType) warnings.push(cnt.noClaimType + ' row(s) have an unrecognised claim type.');
  if (cnt.incGtClaimed) warnings.push(cnt.incGtClaimed + ' row(s) have an incurred amount greater than the claimed amount (kept as given).');
  if (src.notes && src.notes.zeroClaimedWarn && cnt.claimedZero) warnings.push(cnt.claimedZero + ' row(s) have a claimed amount of 0 (kept).');
  if (unknownPolicies.length && !errors.length) warnings.push('Policy number(s) in the file that are not among the client\'s policies: ' + unknownPolicies.join(', ') + '.');
  if (cnt.deniedWithAmt) infos.push(cnt.deniedWithAmt + ' denied row(s) had an incurred amount of Rs ' + ingInr_(deniedAmt) + ' in the file; counted as zero.');
  if (dupRemoved) infos.push(dupRemoved + ' exact duplicate row(s) removed.');

  return {
    ok: errors.length === 0,
    error: errors.join(' '),
    source: det.key, label: src.label, sheet: det.table.name,
    rows: kept, headers: ING_HEADERS.slice(),
    report: {
      source: src.label, sheet: det.table.name, rowsInFile: inFile, duplicatesRemoved: dupRemoved,
      rowsLoaded: kept.length, byCategory: by,
      totals: { claimed: by[ING_SETTLED].claimed + by[ING_PROCESS].claimed + by[ING_DENIED].claimed,
                paid: by[ING_SETTLED].paid, os: by[ING_PROCESS].os },
      warnings: warnings, infos: infos, unknownStatuses: unknownStatuses, newDiseases: newDiseases,
      policies: filePolicies, unknownPolicies: unknownPolicies
    }
  };
}

// ============================================================================
// Section 2 - Google Apps Script glue (not used by the pure tests)
// ============================================================================

function ingSniff_(bytes) {
  const b = (i) => (bytes.length > i ? (bytes[i] & 255) : 0);
  if (b(0) === 0x50 && b(1) === 0x4b) return 'xlsx';          // zip: xlsx
  if (b(0) === 0xd0 && b(1) === 0xcf) return 'xls';           // old binary xls
  return 'text';                                              // csv / tab-separated text
}

function ingParseText_(text, fileName) {
  text = String(text).replace(/^\uFEFF/, '');
  const first = text.split(/\r?\n/)[0] || '';
  const tabs = (first.match(/\t/g) || []).length, commas = (first.match(/,/g) || []).length;
  const delim = tabs > commas ? '\t' : ',';
  const values = Utilities.parseCsv(text, delim);
  if (!values.length) return [];
  return [{ name: fileName || 'file', headers: values[0].map(h => String(h).trim()), rows: values.slice(1) }];
}

// reads every sheet of the uploaded file (base64) into [{name, headers, rows}]
function ingReadTables_(fileContent, fileName) {
  const decoded = Utilities.base64Decode(fileContent);
  const kind = ingSniff_(decoded);
  if (kind === 'text') return ingParseText_(Utilities.newBlob(decoded).getDataAsString('UTF-8'), fileName);

  let tempFile = null, googleFileId = null;
  try {
    const mime = kind === 'xlsx' ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' : 'application/vnd.ms-excel';
    tempFile = getOrCreateTempFolder().createFile(Utilities.newBlob(decoded, mime, fileName));
    const gf = Drive.Files.copy({ title: 'temp_ingest_' + Date.now(), mimeType: MimeType.GOOGLE_SHEETS }, tempFile.getId());
    googleFileId = gf.id;
    const tables = [];
    SpreadsheetApp.openById(googleFileId).getSheets().forEach(sh => {
      const lr = sh.getLastRow(), lc = sh.getLastColumn();
      if (lr < 1 || lc < 1) return;
      const vals = sh.getRange(1, 1, lr, lc).getValues();
      tables.push({ name: sh.getName(), headers: vals[0].map(h => String(h).trim()), rows: vals.slice(1) });
    });
    return tables;
  } finally {
    try { if (tempFile) tempFile.setTrashed(true); } catch (e) {}
    try { if (googleFileId) Drive.Files.remove(googleFileId); } catch (e) {}
  }
}

// ---- ICD dictionary sheet (in the Client_Mapping workbook) -----------------

const ING_DICT_SHEET = 'ICD Standard Map';
const ING_DICT_HEADERS = ['Raw value', 'Standard disease', 'Status', 'Source', 'First seen', 'Count'];

function ingDictSheet_() {
  const ss = getMappingSpreadsheet_();
  let sh = ss.getSheetByName(ING_DICT_SHEET);
  if (!sh) {
    sh = ss.insertSheet(ING_DICT_SHEET);
    sh.appendRow(ING_DICT_HEADERS);
    sh.setFrozenRows(1);
    const now = new Date();
    const rows = ING_SEED_ALIASES.map(a => [a[0], a[1], 'Seeded', 'Built-in', now, '']);
    sh.getRange(2, 1, rows.length, ING_DICT_HEADERS.length).setValues(rows);
    sh.getRange(1, 1, 1, ING_DICT_HEADERS.length).setFontWeight('bold');
  }
  return sh;
}

// returns { normRaw: standard } for rows that have a standard disease filled in
function ingLoadDict_() {
  const dict = {};
  try {
    const sh = ingDictSheet_();
    const vals = sh.getDataRange().getValues();
    for (let i = 1; i < vals.length; i++) {
      const raw = ingNorm_(vals[i][0]), std = ingText_(vals[i][1]);
      if (raw && std) dict[raw] = std;
    }
  } catch (e) { console.log('ICD dictionary not available: ' + e.message); }
  return dict;
}

// adds the "To review" raw values to the dictionary sheet as Pending (standard left blank for the user)
function ingSaveNewDiseases_(newDiseases, label) {
  try {
    const names = Object.keys(newDiseases || {});
    if (!names.length) return;
    const sh = ingDictSheet_();
    const vals = sh.getDataRange().getValues();
    const have = {};
    for (let i = 1; i < vals.length; i++) have[ingNorm_(vals[i][0])] = i + 1;
    const add = [];
    names.forEach(n => {
      const k = ingNorm_(n);
      if (have[k]) return;
      add.push([n, '', 'Pending', label, new Date(), newDiseases[n]]);
    });
    if (add.length) sh.getRange(sh.getLastRow() + 1, 1, add.length, ING_DICT_HEADERS.length).setValues(add);
  } catch (e) { console.log('Could not save new diseases: ' + e.message); }
}

// ---- backup, load log, alert ----------------------------------------------

function ingBackupClaims_(ss) {
  try {
    const sh = ss.getSheetByName('Claims Data');
    if (!sh || sh.getLastRow() < 2) return '';
    const name = 'Claims Backup ' + Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd HH.mm');
    const copy = sh.copyTo(ss);
    copy.setName(name);
    copy.hideSheet();
    // keep only the three newest backups
    const backups = ss.getSheets().filter(s => /^Claims Backup /.test(s.getName())).sort((a, b) => a.getName() < b.getName() ? -1 : 1);
    while (backups.length > 3) ss.deleteSheet(backups.shift());
    return name;
  } catch (e) { console.log('Backup failed: ' + e.message); return ''; }
}

function ingWriteLog_(ss, fileName, rep, backupName) {
  try {
    let sh = ss.getSheetByName('Load Log');
    if (!sh) {
      sh = ss.insertSheet('Load Log');
      sh.appendRow(['Time', 'User', 'File', 'Source', 'Rows in file', 'Duplicates removed', 'Rows loaded', 'Claimed', 'Paid', 'OS',
        'Settled rows', 'In Process rows', 'Denied rows', 'Backup', 'Warnings']);
      sh.setFrozenRows(1);
    }
    sh.appendRow([new Date(), getCurrentUserEmail_(), fileName, rep.source, rep.rowsInFile, rep.duplicatesRemoved, rep.rowsLoaded,
      rep.totals.claimed, rep.totals.paid, rep.totals.os, rep.byCategory[ING_SETTLED].rows, rep.byCategory[ING_PROCESS].rows,
      rep.byCategory[ING_DENIED].rows, backupName || '', rep.warnings.join(' | ')]);
  } catch (e) { console.log('Load log failed: ' + e.message); }
}

function ingAlert_(subject, body) {
  try {
    const to = PropertiesService.getScriptProperties().getProperty('alert_email') || ING_ALERT_EMAIL;
    MailApp.sendEmail(to, '[Claims Dashboard] ' + subject, body);
  } catch (e) { console.log('Alert e-mail failed: ' + e.message); }
}

// ---- hook used by uploadFile() --------------------------------------------

// returns { data, columnMapping, report } in the same shape as parseExcelFile(); throws on a hard stop
function ingestParseForUpload_(fileContent, fileName, opts) {
  const tables = ingReadTables_(fileContent, fileName);
  if (!tables.length) throw new Error('The file has no readable data.');
  const res = ingStandardise_(tables, { dict: ingLoadDict_(), policyNumbers: (opts && opts.policyNumbers) || [], source: (opts && opts.source) || '' });
  if (!res.ok) throw new Error(res.error);
  ingSaveNewDiseases_(res.report.newDiseases, res.label);
  return { data: res.rows, columnMapping: autoMapColumns(res.headers), report: res.report, headers: res.headers };
}

// Settings tab check from the editor: creates the ICD dictionary tab if it is missing
function ingSetupDictionary() { ingDictSheet_(); return 'ICD Standard Map is ready'; }

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { ING_HEADERS, ING_SOURCES, ingStandardise_, ingDate_, ingNum_, ingRelation_, ingChapterFromCode_, ingDetect_, ingBaseDictionary_ };
}
