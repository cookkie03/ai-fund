/** Insider trades: the Form 4 filings of a company on SEC EDGAR. */
import { z } from "zod";
import { errorText, logger } from "../../log.ts";
import type { InsiderTrade } from "../contracts.ts";
import { addDays } from "../vendor-times.ts";
import { toNumber } from "./http.ts";
import { secCompany, secJson, secText } from "./sec.ts";
import { children, find, parseXml, textOf, type XmlNode } from "./xml.ts";

const log = logger("data.sec");
const DAYS_BACK = 120;
const MAX_FILINGS = 50;

const submissions = z.object({
  filings: z.object({
    recent: z.object({
      form: z.array(z.string()),
      filingDate: z.array(z.string()),
      accessionNumber: z.array(z.string()),
      primaryDocument: z.array(z.string()),
    }),
  }),
});

const TRANSACTION_CODES: Record<string, string> = {
  A: "Grant, award or other acquisition pursuant to Rule 16b-3(d)",
  C: "Conversion of derivative security",
  D: "Disposition to the issuer of issuer equity securities pursuant to Rule 16b-3(e)",
  E: "Expiration of short derivative position",
  F: "Payment of exercise price or tax liability by delivering or withholding securities incident to the receipt, " +
    "exercise or vesting of a security issued in accordance with Rule 16b-3",
  G: "Bona fide gift",
  H: "Expiration (or cancellation) of long derivative position with value received",
  I: "Discretionary transaction in accordance with Rule 16b-3(f) " +
    "resulting in acquisition or disposition of issuer securities",
  J: "Other acquisition or disposition (describe transaction)",
  L: "Small acquisition under Rule 16a-6",
  M: "Exercise or conversion of derivative security exempted pursuant to Rule 16b-3",
  O: "Exercise of out-of-the-money derivative security",
  P: "Open market or private purchase of non-derivative or derivative security",
  S: "Open market or private sale of non-derivative or derivative security",
  U: "Disposition pursuant to a tender of shares in a change of control transaction",
  W: "Acquisition or disposition by will or the laws of descent and distribution",
  X: "Exercise of in-the-money or at-the-money derivative security",
  Z: "Deposit into or withdrawal from voting trust",
};

/** The readable name of a code; the code itself when unknown; null when there is no code. */
const describe = (names: Record<string, string>, code: string | null) => (code ? (names[code] ?? code) : null);

/** Every `<name><value>…</value></name>` below an element, by name. */
function valuesBelow(node: XmlNode, into: Map<string, string> = new Map()): Map<string, string> {
  const value = textOf(node, "value");
  if (value !== null) into.set(node.name, value);
  for (const child of node.children) valuesBelow(child, into);
  return into;
}

/** The text of the footnotes an element points to, or null. */
function footnotesOf(row: XmlNode, footnotes: Map<string, string>): string | null {
  const ids = new Set<string>();
  /** Collects the footnote ids found in this node and inside it. */
  const walk = (node: XmlNode) => {
    if (node.name === "footnoteId" && node.attrs.id) ids.add(node.attrs.id);
    node.children.forEach(walk);
  };
  walk(row);
  return [...ids].map((id) => footnotes.get(id)).filter(Boolean).join("; ") || null;
}

/** A `true`/`1` flag of the owner relationship; null when the filing does not say. */
function flag(node: XmlNode | undefined, name: string): boolean | null {
  const text = textOf(node, name);
  return text === null ? null : text === "1" || text === "true";
}

/** The trades and holdings of one Form 4 document. */
export function parseForm4(xml: string, symbol: string, filingUrl: string): InsiderTrade[] {
  const root = parseXml(xml.trim());
  const owners = children(root, "reportingOwner");
  const relationship = find(owners[0], "reportingOwnerRelationship");
  /** One field of all the filing owners, joined with ";", or null. */
  const all = (name: string) => owners.map((owner) => textOf(owner, "reportingOwnerId", name)).join(";") || null;
  const footnotes = new Map(
    children(find(root, "footnotes"), "footnote").map((note) => [note.attrs.id ?? "", note.text.trim()]),
  );
  const filing = {
    symbol: (textOf(root, "issuer", "issuerTradingSymbol") ?? symbol).toUpperCase(),
    source: "openbb:sec",
    filing_date: textOf(root, "ownerSignature", "signatureDate") ?? textOf(root, "periodOfReport"),
    owner_name: all("rptOwnerName"),
    owner_cik: all("rptOwnerCik"),
    owner_title: textOf(relationship, "officerTitle"),
    company_name: textOf(root, "issuer", "issuerName"),
    company_cik: textOf(root, "issuer", "issuerCik"),
    director: flag(relationship, "isDirector"),
    officer: flag(relationship, "isOfficer"),
    ten_percent_owner: flag(relationship, "isTenPercentOwner"),
    other: flag(relationship, "isOther"),
    other_text: textOf(relationship, "otherText"),
    filing_url: filingUrl,
  };
  const plain = find(root, "nonDerivativeTable");
  const transactions = children(plain, "nonDerivativeTransaction");
  const rows = [
    ...(transactions.length ? transactions : children(plain, "nonDerivativeHolding")),
    ...children(find(root, "derivativeTable"), "derivativeTransaction"),
  ];
  return rows.map((row) => {
    const values = valuesBelow(row);
    /** The value of a field, or null. */
    const get = (name: string) => values.get(name) ?? null;
    /** A field read as a number. */
    const number = (name: string) => toNumber(values.get(name));
    const acquired = get("transactionAcquiredDisposedCode");
    const ownership = get("directOrIndirectOwnership");
    return {
      ...filing,
      transaction_date: get("transactionDate")?.slice(0, 10) ?? null,
      form: textOf(row, "transactionCoding", "transactionFormType") ?? textOf(root, "documentType"),
      security_type: get("securityTitle"),
      transaction_type: describe(TRANSACTION_CODES, textOf(row, "transactionCoding", "transactionCode")),
      transaction_timeliness: describe({ E: "Early", L: "Late" }, get("transactionTimeliness")),
      acquisition_or_disposition: describe({ A: "Acquisition", D: "Disposition" }, acquired),
      securities_transacted: number("transactionShares"),
      transaction_price: number("transactionPricePerShare"),
      transaction_value: number("transactionTotalValue"),
      securities_owned: number("sharesOwnedFollowingTransaction"),
      value_owned: number("valueOwnedFollowingTransaction"),
      ownership_type: describe({ D: "Direct", I: "Indirect" }, ownership),
      nature_of_ownership: get("natureOfOwnership"),
      conversion_exercise_price: number("conversionOrExercisePrice"),
      exercise_date: get("exerciseDate"),
      expiration_date: get("expirationDate"),
      deemed_execution_date: get("deemedExecutionDate"),
      underlying_security_title: get("underlyingSecurityTitle"),
      underlying_security_shares: number("underlyingSecurityShares"),
      underlying_security_value: number("underlyingSecurityValue"),
      footnote: footnotesOf(row, footnotes),
    };
  });
}

/** The trades in the newest Form 4 filings of the last 120 days, at most 50 filings, newest first. */
export async function secInsiderTrades(symbol: string, userAgent: string): Promise<InsiderTrade[]> {
  const company = await secCompany(symbol, userAgent);
  if (!company) return [];
  const url = `https://data.sec.gov/submissions/CIK${String(company.cik).padStart(10, "0")}.json`;
  const answer = await secJson(url, submissions, userAgent);
  if (!answer) return [];
  const { form, filingDate, accessionNumber, primaryDocument } = answer.filings.recent;
  const oldest = addDays(new Date().toISOString().slice(0, 10), -DAYS_BACK);
  const documents = form.flatMap((type, index) => {
    // The document listed is a web view in a folder; the XML itself has the same name one level up.
    const file = primaryDocument[index]?.split("/").at(-1);
    if (type !== "4" || !file?.endsWith(".xml") || (filingDate[index] ?? "") < oldest) return [];
    const folder = accessionNumber[index]?.replaceAll("-", "");
    return [`https://www.sec.gov/Archives/edgar/data/${company.cik}/${folder}/${file}`];
  });
  const filings = await Promise.all(documents.slice(0, MAX_FILINGS).map(async (address) => {
    const xml = await secText(address, userAgent);
    if (xml === null) return [];
    try {
      return parseForm4(xml, symbol, address);
    } catch (error) {
      log.warning(`Skipped an unreadable Form 4 ${address}: ${errorText(error)}`);
      return [];
    }
  }));
  return filings.flat().filter((trade) => trade.filing_date)
    .sort((a, b) => (b.filing_date as string).localeCompare(a.filing_date as string));
}
