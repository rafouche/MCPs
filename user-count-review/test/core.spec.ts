import { describe, expect, it } from "vitest";
import { analyzeTemplate, buildWriteBody, countLicensedUsers, exceedsThreshold, verifyReadBack } from "../src/core";
import { haloAllowed } from "../src/halo";
import template from "./fixtures/template.json";
import users from "./fixtures/users.json";

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));
const RULE = { billableItemId: 2, seatItemId: 1361, clientId: 5 };

describe("count rule", () => {
  it("counts each user with at least one license once, whatever the SKUs", () => {
    const r = countLicensedUsers(users);
    expect(r.count).toBe(3); // ann (2 SKUs) counts once, bob, former
    expect(r.totalUsers).toBe(6);
  });
  it("counts a disabled account that still holds a license, and reports it", () => {
    const r = countLicensedUsers(users);
    expect(r.disabledLicensed).toBe(1);
    expect(r.disabledUsers).toEqual(["former@example.test"]);
  });
  it("does not count unlicensed users: shared mailbox, guest, no license list, null", () => {
    expect(countLicensedUsers([{ id: "1", accountEnabled: false, assignedLicenses: [] }, { id: "2" }, { id: "3", assignedLicenses: null }, null]).count).toBe(0);
  });
  it("does not count the same user twice if CIPP repeats a row", () => {
    const u = { id: "X1", userPrincipalName: "a@b.c", accountEnabled: true, assignedLicenses: [{ skuId: "s" }] };
    expect(countLicensedUsers([u, { ...u, id: "x1" }]).count).toBe(1);
  });
  it("counts a licensed guest (the rule is: any user with a license)", () => {
    expect(countLicensedUsers([{ id: "g", userType: "Guest", assignedLicenses: [{ skuId: "s" }] }]).count).toBe(1);
  });
  it("throws when CIPP's answer is not a list (an error object must never read as zero users)", () => {
    expect(() => countLicensedUsers({ Results: "error" })).toThrow();
  });
});

describe("threshold: larger of 20 percent and 5 users", () => {
  it("small client: 5 users is the bar", () => {
    expect(exceedsThreshold(8, 13, 20, 5)).toBe(false); // +5 is not more than 5
    expect(exceedsThreshold(8, 14, 20, 5)).toBe(true);
    expect(exceedsThreshold(8, 2, 20, 5)).toBe(true); // drops count too
  });
  it("large client: 20 percent is the bar", () => {
    expect(exceedsThreshold(100, 120, 20, 5)).toBe(false);
    expect(exceedsThreshold(100, 121, 20, 5)).toBe(true);
  });
});

describe("template pattern", () => {
  it("finds the one billable line and the optional seat line", () => {
    expect(analyzeTemplate(template, RULE)).toEqual({ ok: true, billableLineId: 101, seatLineId: 103, currentQty: 10, seatQty: 10, rate: 100 });
  });
  it("works without a seat line", () => {
    const t = clone(template); t.lines = t.lines.filter((l) => l._itemid !== 1361);
    expect(analyzeTemplate(t, RULE)).toMatchObject({ ok: true, seatLineId: null, seatQty: null });
  });
  it("needs setup: no billable line, two billable lines, two seat lines, wrong client, no lines", () => {
    const none = clone(template); none.lines = none.lines.filter((l) => l._itemid !== 2);
    const two = clone(template); two.lines.push({ ...two.lines[0], id: 999 });
    const seats = clone(template); seats.lines.push({ ...seats.lines[2], id: 998 });
    const { lines, ...noLines } = clone(template);
    for (const t of [none, two, seats, noLines]) expect(analyzeTemplate(t, RULE).ok).toBe(false);
    expect(analyzeTemplate(template, { ...RULE, clientId: 6 }).ok).toBe(false);
  });
});

describe("write body", () => {
  it("sends every line with its id and changes only qty_order on the target lines", () => {
    const body = buildWriteBody(template, [101, 103], 12);
    expect(body).toHaveLength(1);
    expect(body[0].id).toBe(-5);
    expect(Object.keys(body[0])).toEqual(["id", "lines"]); // no header fields
    expect(body[0].lines.map((l) => l.id)).toEqual([101, 102, 103]);
    const expected = clone(template.lines); expected[0].qty_order = 12; expected[2].qty_order = 12;
    expect(body[0].lines).toEqual(expected);
    expect(template.lines[0].qty_order).toBe(10); // the copy read from Halo is not modified
  });
  it("refuses a target line that is not on the template", () => {
    expect(() => buildWriteBody(template, [101, 555], 12)).toThrow();
  });
});

describe("read-back: only the quantities changed", () => {
  const written = () => { // what Halo should return after 10 -> 12
    const t = clone(template);
    t.lines[0].qty_order = 12; t.lines[0].net_amount = 1200; t.lines[0].total_price = 1200; t.lines[2].qty_order = 12;
    t.total = 1200; t.last_modified = "2026-12-14T09:00:00"; t.change_seq = 4; t.last_change_agent = 17;
    return t;
  };
  it("passes when only the target quantities, Halo's totals and change stamps differ", () => {
    const r = verifyReadBack(template, written(), [101, 103], 12);
    expect(r.problems).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.quantities).toEqual([{ line_id: 101, before: 10, after: 12 }, { line_id: 103, before: 10, after: 12 }]);
  });
  it("passes a same-quantity write that changes nothing", () => {
    expect(verifyReadBack(template, clone(template), [101, 103], 10).ok).toBe(true);
  });
  it("fails when the quantity did not take", () => {
    const t = written(); t.lines[2].qty_order = 10;
    expect(verifyReadBack(template, t, [101, 103], 12).ok).toBe(false);
  });
  it("fails when a price changed on a target line", () => {
    const t = written(); t.lines[0].unit_price = 110;
    const r = verifyReadBack(template, t, [101, 103], 12);
    expect(r.ok).toBe(false);
    expect(r.problems.join(" ")).toContain("line 101 unit_price");
  });
  it("fails when a description changed", () => {
    const t = written(); t.lines[0].item_shortdescription = "Managed IT Services for December";
    expect(verifyReadBack(template, t, [101, 103], 12).ok).toBe(false);
  });
  it("fails when another line changed at all, quantity or total", () => {
    const a = written(); a.lines[1].qty_order = 501;
    const b = written(); b.lines[1].net_amount = 5;
    expect(verifyReadBack(template, a, [101, 103], 12).ok).toBe(false);
    expect(verifyReadBack(template, b, [101, 103], 12).ok).toBe(false);
  });
  it("fails when a line is missing, added or duplicated", () => {
    const gone = written(); gone.lines.splice(1, 1);
    const added = written(); added.lines.push({ ...added.lines[1], id: 104 });
    const dup = written(); dup.lines.push(clone(dup.lines[1]));
    for (const t of [gone, added, dup]) expect(verifyReadBack(template, t, [101, 103], 12).ok).toBe(false);
  });
  it("fails when a header field changed (dates, disabled, notes)", () => {
    for (const patch of [{ disabled: true }, { notes_1: "x" }, { nextcreationdate: "2027-01-01" }]) {
      expect(verifyReadBack(template, { ...written(), ...patch }, [101, 103], 12).ok).toBe(false);
    }
  });
  it("fails when the template cannot be read back", () => {
    expect(verifyReadBack(template, null, [101, 103], 12).ok).toBe(false);
  });
});

describe("Halo call allowlist", () => {
  it("allows only the three calls the app needs", () => {
    expect(haloAllowed("GET", "/RecurringInvoice/-62")).toBe(true);
    expect(haloAllowed("GET", "/Client/69")).toBe(true);
    expect(haloAllowed("POST", "/RecurringInvoice")).toBe(true);
  });
  it("refuses everything else", () => {
    for (const [m, p] of [["POST", "/Client"], ["DELETE", "/RecurringInvoice/-62"], ["POST", "/RecurringInvoice/process"], ["GET", "/Invoice/1"], ["POST", "/Invoice"], ["GET", "/Client/69/../Agent"], ["GET", "/Tickets"], ["POST", "/RecurringInvoice/-62"]]) {
      expect(haloAllowed(m, p)).toBe(false);
    }
  });
});
