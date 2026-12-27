import { describe, expect, it } from "vitest";
import { bookingKey, bookingsToAnnounce, demoBookedMessage, pruneAnnounced, type NewBooking } from "@/lib/demo-booked";

const now = new Date("2026-12-27T12:00:00Z");
const b = (over: Partial<NewBooking> = {}): NewBooking => ({
  uri: "https://api.calendly.com/scheduled_events/abc", email: "jane@firm.com", name: "Jane Doe",
  start: new Date("2026-12-29T18:00:00Z"), bookedAt: new Date("2026-12-27T11:00:00Z"), hosts: ["Chris Sanz"], rescheduled: false, ...over,
});

describe("bookingsToAnnounce", () => {
  it("announces a fresh booking once", () => {
    expect(bookingsToAnnounce([b(), b()], {}, () => true, now)).toHaveLength(1);
    expect(bookingsToAnnounce([b()], { [bookingKey(b())]: now.toISOString() }, () => true, now)).toHaveLength(0);
  });
  it("skips old bookings and our own people", () => {
    expect(bookingsToAnnounce([b({ bookedAt: new Date("2026-12-25T11:00:00Z") })], {}, () => true, now)).toHaveLength(0);
    expect(bookingsToAnnounce([b({ email: "alex@silentwitness.ai" })], {}, () => true, now)).toHaveLength(0);
  });
  it("waits a little for the HubSpot deal, then posts without it", () => {
    expect(bookingsToAnnounce([b({ bookedAt: new Date("2026-12-27T11:55:00Z") })], {}, () => false, now)).toHaveLength(0);
    expect(bookingsToAnnounce([b()], {}, () => false, now)).toHaveLength(1);
  });
  it("forgets keys after a week", () => {
    expect(pruneAnnounced({ old: "2026-12-10T00:00:00Z", fresh: "2026-12-26T00:00:00Z" }, now)).toEqual({ fresh: "2026-12-26T00:00:00Z" });
  });
});

describe("demoBookedMessage", () => {
  it("shows Pacific time, links the deal and marks a re-booking", () => {
    const m = demoBookedMessage(b({ rescheduled: true }), { id: "9", name: "Doe & Co", company: null, phone: "+1555", source: "meta_ads", ad: "Rotator Cuff" }, "148349267");
    const all = JSON.stringify(m.blocks);
    expect(m.text).toContain("Demo rescheduled");
    expect(all).toContain("10:00");
    expect(all).toContain("record/0-3/9|Doe &amp; Co");
    expect(all).toContain("meta ads · Rotator Cuff");
  });
});
