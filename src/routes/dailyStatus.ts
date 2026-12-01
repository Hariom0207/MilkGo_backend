import { Router } from "express";
import { db } from "../config/firebase.js";
import { HttpError } from "../lib/errors.js";
import { kolkataDate, scopeIdFromReq, scopedDocs } from "../lib/scope.js";

// Customer × product register for one day. Quantities are summed per product name
// (sale items store the name, not a product id). Money is integer paise.
const router = Router();

type Item = { name?: string; unit?: string; quantity?: number; rate?: number; amount?: number };
type Order = { id: string; customerId?: string; customerName?: string; time?: string; status?: string; total?: number; items?: Item[] };

const itemAmount = (i: Item) => i.amount ?? Math.round((Number(i.quantity) || 0) * (Number(i.rate) || 0));
const orderAmount = (o: Order) => o.total ?? (o.items ?? []).reduce((s, i) => s + itemAmount(i), 0);
const round = (n: number) => Math.round(n * 1000) / 1000;

router.get("/", async (req, res) => {
  const date = typeof req.query.date === "string" && req.query.date ? req.query.date : kolkataDate();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new HttpError(400, "date must be YYYY-MM-DD");
  const vendorId = scopeIdFromReq(req);

  let q = db.collection("salesOrders").where("date", "==", date);
  if (vendorId) q = q.where("vendorId", "==", vendorId);
  const [orderSnap, customers, products] = await Promise.all([
    q.limit(2000).get(),
    scopedDocs("customers", vendorId),
    scopedDocs("products", vendorId),
  ]);
  const orders = orderSnap.docs
    .map((d) => ({ id: d.id, ...d.data() }) as Order)
    .sort((a, b) => String(a.time ?? "").localeCompare(String(b.time ?? "")));

  // Columns: catalog products first, then any item names sold that day that are not in the catalog.
  const columns = new Map<string, { name: string; unit: string; rate: number }>();
  for (const p of products) {
    const name = String(p.name ?? "").trim();
    if (!name || columns.has(name)) continue;
    columns.set(name, { name, unit: String(p.unit ?? ""), rate: Number(p.sellRate ?? p.defaultRate ?? 0) });
  }
  for (const o of orders) {
    for (const i of o.items ?? []) {
      const name = String(i.name ?? "").trim() || "Item";
      if (!columns.has(name)) columns.set(name, { name, unit: i.unit ?? "", rate: Number(i.rate) || 0 });
    }
  }

  type Row = {
    customerId: string;
    code: string;
    name: string;
    qty: Record<string, number>;
    amount: number;
    status: string | null;
    orderIds: string[];
  };
  const rows = new Map<string, Row>();
  for (const c of customers) {
    if (c.status === "pending") continue;
    rows.set(String(c.id), { customerId: String(c.id), code: String(c.code ?? ""), name: String(c.name ?? "Customer"), qty: {}, amount: 0, status: null, orderIds: [] });
  }

  const totals: Record<string, number> = {};
  let amount = 0;
  for (const o of orders) {
    const id = o.customerId || `name:${o.customerName ?? ""}`;
    let row = rows.get(id);
    if (!row) {
      // Order for a customer outside the list (deleted or pending): still show it.
      row = { customerId: o.customerId ?? "", code: "", name: o.customerName || "Customer", qty: {}, amount: 0, status: null, orderIds: [] };
      rows.set(id, row);
    }
    for (const i of o.items ?? []) {
      const name = String(i.name ?? "").trim() || "Item";
      const qty = Number(i.quantity) || 0;
      row.qty[name] = round((row.qty[name] ?? 0) + qty);
      totals[name] = round((totals[name] ?? 0) + qty);
    }
    const value = orderAmount(o);
    row.amount += value;
    amount += value;
    row.orderIds.push(o.id);
    // Any pending order keeps the row pending.
    const status = o.status === "Delivered" || o.status === "Paid" ? "Delivered" : "Pending";
    row.status = row.status === "Pending" ? "Pending" : status;
  }

  const list = [...rows.values()].sort((a, b) =>
    (a.code || "~").localeCompare(b.code || "~", undefined, { numeric: true }) || a.name.localeCompare(b.name),
  );

  res.json({
    date,
    products: [...columns.values()],
    rows: list,
    totals: {
      qty: totals,
      amount,
      orders: orders.length,
      pending: orders.filter((o) => o.status !== "Delivered" && o.status !== "Paid").length,
      customersWithoutOrder: list.filter((r) => !r.orderIds.length).length,
    },
  });
});

export default router;
