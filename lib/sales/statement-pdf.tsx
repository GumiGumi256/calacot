import React from "react";
import { readFile } from "node:fs/promises";
import { currencyDecimals, formatDate } from "@/lib/format";
import type { ClientStatement } from "./statement";

/** Grouped amount without the currency code, for table columns. Negative balances mean the client is in credit. */
function amount(currency: string, value: string, { blankZero = false } = {}) {
  const n = Number(value);
  if (blankZero && n === 0) return "";
  const digits = currencyDecimals(currency);
  const body = new Intl.NumberFormat("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits }).format(Math.abs(n));
  return n < 0 ? `${body} CR` : body;
}
const money = (currency: string, value: string) => `${currency} ${amount(currency, value)}`;

/** Statement of account PDF (Node runtime). Instructions are the approved payment instructions in force today. */
export async function renderStatementPdf(s: ClientStatement, instructions: string) {
  const { Document, Page, View, Text, Image, StyleSheet, renderToBuffer, Font } = await import("@react-pdf/renderer");
  Font.register({ family: "Calacot", src: `${process.cwd()}/node_modules/next/dist/compiled/@vercel/og/Geist-Regular.ttf` });
  const logo = await readFile(`${process.cwd()}/public/calacot-logo.png`);
  const st = StyleSheet.create({
    page: { paddingTop: 95, paddingHorizontal: 40, paddingBottom: 55, fontFamily: "Calacot", fontSize: 8.5, lineHeight: 1.45, color: "#202026" },
    header: { position: "absolute", top: 24, left: 40, right: 40, height: 60, borderBottomWidth: 2, borderBottomColor: "#ffc919", flexDirection: "row", justifyContent: "space-between" },
    logo: { width: 120, height: 32, objectFit: "contain" },
    meta: { textAlign: "right", fontSize: 9 },
    title: { fontSize: 19, lineHeight: 1.3, marginBottom: 6 },
    muted: { color: "#666666" },
    parties: { flexDirection: "row", justifyContent: "space-between", marginVertical: 12 },
    party: { width: "48%" },
    label: { fontSize: 7.5, color: "#666666", textTransform: "uppercase", marginBottom: 2 },
    currency: { fontSize: 12, marginTop: 14, marginBottom: 6 },
    summary: { flexDirection: "row", backgroundColor: "#f5f5f3", padding: 8, marginBottom: 8 },
    summaryCell: { width: "25%" },
    summaryValue: { fontSize: 10 },
    due: { fontSize: 11 },
    row: { flexDirection: "row", borderBottomWidth: 0.5, borderBottomColor: "#dddddd", paddingVertical: 5 },
    head: { backgroundColor: "#f5f5f5", color: "#444444" },
    date: { width: "12%" },
    ref: { width: "20%", paddingRight: 6 },
    desc: { width: "32%", paddingRight: 6 },
    num: { width: "12%", textAlign: "right" },
    aging: { flexDirection: "row", marginTop: 8 },
    agingCell: { width: "20%", borderWidth: 0.5, borderColor: "#dddddd", padding: 5 },
    note: { marginTop: 6, color: "#444444" },
    section: { marginTop: 14 },
  });
  const pdf = (
    <Document title={`Statement of account ${s.client.name}`} author={s.issuer.legalName || "Calacot"}>
      <Page size="A4" style={st.page}>
        <View fixed style={st.header}>
          {/* PDF Image has no HTML alt attribute. */}
          {/* eslint-disable-next-line jsx-a11y/alt-text */}
          <Image style={st.logo} src={`data:image/png;base64,${logo.toString("base64")}`} />
          <View style={st.meta}>
            <Text>STATEMENT OF ACCOUNT</Text>
            <Text>{formatDate(s.period.from)} to {formatDate(s.period.to)}</Text>
            <Text>Generated {formatDate(s.today)}</Text>
          </View>
        </View>
        <Text style={st.title}>Statement of account</Text>
        <Text style={st.muted}>All amounts are in the currency shown for each section. Dates are in Kampala time.</Text>
        <View style={st.parties}>
          <View style={st.party}>
            <Text style={st.label}>Client</Text>
            <Text>{s.client.name}</Text>
            {s.client.legalName ? <Text>{s.client.legalName}</Text> : null}
            {s.client.address ? <Text>{s.client.address}</Text> : null}
            {s.client.taxIdentifier ? <Text>TIN: {s.client.taxIdentifier}</Text> : null}
          </View>
          <View style={st.party}>
            <Text style={st.label}>From</Text>
            <Text>{s.issuer.legalName}</Text>
            {s.issuer.address ? <Text>{s.issuer.address}</Text> : null}
            <Text>{[s.issuer.email, s.issuer.phone].filter(Boolean).join(" | ")}</Text>
            {s.issuer.taxIdentifier ? <Text>TIN: {s.issuer.taxIdentifier}</Text> : null}
          </View>
        </View>
        {s.currencies.length === 0 ? <Text style={st.section}>There are no invoices or payments on this account.</Text> : null}
        {s.currencies.map((c) => (
          <View key={c.currency}>
            <Text style={st.currency}>{c.currency} account</Text>
            <View style={st.summary} wrap={false}>
              <View style={st.summaryCell}><Text style={st.label}>Opening balance</Text><Text style={st.summaryValue}>{money(c.currency, c.opening)}</Text></View>
              <View style={st.summaryCell}><Text style={st.label}>Charges</Text><Text style={st.summaryValue}>{money(c.currency, c.invoiced)}</Text></View>
              <View style={st.summaryCell}><Text style={st.label}>Payments and credits</Text><Text style={st.summaryValue}>{money(c.currency, c.received)}</Text></View>
              <View style={st.summaryCell}><Text style={st.label}>{Number(c.closing) < 0 ? "In credit" : "Balance due"}</Text><Text style={st.due}>{money(c.currency, String(Math.abs(Number(c.closing))))}</Text></View>
            </View>
            <View style={[st.row, st.head]} wrap={false}>
              <Text style={st.date}>Date</Text>
              <Text style={st.ref}>Reference</Text>
              <Text style={st.desc}>Details</Text>
              <Text style={st.num}>Charges</Text>
              <Text style={st.num}>Credits</Text>
              <Text style={st.num}>Balance</Text>
            </View>
            <View style={st.row} wrap={false}>
              <Text style={st.date}>{formatDate(s.period.from)}</Text>
              <Text style={st.ref}></Text>
              <Text style={st.desc}>Opening balance</Text>
              <Text style={st.num}></Text>
              <Text style={st.num}></Text>
              <Text style={st.num}>{amount(c.currency, c.opening)}</Text>
            </View>
            {c.rows.map((r) => (
              <View key={r.kind + r.id} style={st.row} wrap={false}>
                <Text style={st.date}>{formatDate(r.date)}</Text>
                <Text style={st.ref}>{r.reference}</Text>
                <Text style={st.desc}>{r.description}</Text>
                <Text style={st.num}>{amount(c.currency, r.debit, { blankZero: true })}</Text>
                <Text style={st.num}>{amount(c.currency, r.credit, { blankZero: true })}</Text>
                <Text style={st.num}>{amount(c.currency, r.balance)}</Text>
              </View>
            ))}
            <View style={st.row} wrap={false}>
              <Text style={st.date}>{formatDate(s.period.to)}</Text>
              <Text style={st.ref}></Text>
              <Text style={st.desc}>Closing balance</Text>
              <Text style={st.num}></Text>
              <Text style={st.num}></Text>
              <Text style={st.num}>{amount(c.currency, c.closing)}</Text>
            </View>
            {c.aging ? (
              <View wrap={false}>
                <View style={st.aging}>
                  {([["Not yet due", c.aging.current], ["1-30 days overdue", c.aging.days1to30], ["31-60 days", c.aging.days31to60], ["61-90 days", c.aging.days61to90], ["Over 90 days", c.aging.over90]] as const).map(([label, value]) => (
                    <View key={label} style={st.agingCell}><Text style={st.label}>{label}</Text><Text>{amount(c.currency, value)}</Text></View>
                  ))}
                </View>
              </View>
            ) : null}
            {c.open && c.open.length > 0 ? (
              <View style={st.section}>
                <Text style={st.label}>Unpaid invoices</Text>
                {c.open.map((o) => (
                  <View key={o.id} style={st.row} wrap={false}>
                    <Text style={st.ref}>{o.number}</Text>
                    <Text style={st.desc}>{o.dueOn ? `Due ${formatDate(o.dueOn)}${o.daysLate > 0 ? `, ${o.daysLate} day${o.daysLate === 1 ? "" : "s"} overdue` : ""}` : "No due date"}</Text>
                    <Text style={st.date}></Text>
                    <Text style={st.num}>{amount(c.currency, o.total)}</Text>
                    <Text style={st.num}></Text>
                    <Text style={st.num}>{amount(c.currency, o.balance)}</Text>
                  </View>
                ))}
              </View>
            ) : null}
            {Number(c.unapplied) > 0 ? <Text style={st.note}>Includes {money(c.currency, c.unapplied)} received and not yet applied to an invoice.</Text> : null}
            {c.awaitingVerification.count > 0 ? <Text style={st.note}>{money(c.currency, c.awaitingVerification.amount)} recently received is still being verified and is not shown above.</Text> : null}
          </View>
        ))}
        {instructions ? (
          <View style={st.section} wrap={false}>
            <Text style={st.label}>How to pay</Text>
            <Text>{instructions}</Text>
            <Text style={st.note}>Please quote the invoice number with your payment. If your records differ from this statement, contact us.</Text>
          </View>
        ) : null}
      </Page>
    </Document>
  );
  const bytes = await renderToBuffer(pdf);
  // Renderer drops dynamic footer text; stamp page numbers after layout as the invoice PDF does.
  const { PDFDocument, StandardFonts, rgb } = await import("pdf-lib");
  const output = await PDFDocument.load(bytes);
  const font = await output.embedFont(StandardFonts.Helvetica);
  const pages = output.getPages();
  pages.forEach((page, index) => {
    page.drawText(`Statement of account | ${s.period.from} to ${s.period.to}`, { x: 40, y: 20, size: 8, font, color: rgb(0.4, 0.4, 0.4) });
    const label = `Page ${index + 1} of ${pages.length}`;
    page.drawText(label, { x: page.getWidth() - 40 - font.widthOfTextAtSize(label, 8), y: 20, size: 8, font, color: rgb(0.4, 0.4, 0.4) });
  });
  return Buffer.from(await output.save());
}
