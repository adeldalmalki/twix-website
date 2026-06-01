# Twix Digital Gateway — Project Notes

> **Living document.** Read first at the start of every session. Update and commit last at the end of every session. This is the handoff mechanism for both Claude Code and strategy sessions.

---

## Project Goal
Achieve Meta Business Verification for Twix Digital Gateway Ltd → unlock WhatsApp Business API (Clinic Assistant app) for production use with real clinics.

## Locked Business Story
Twix is a **healthcare technology company — software for small-to-medium clinics and medical complexes in Saudi Arabia and the GCC.** One clean story. Every page, every product, every pixel says only this.

## Honesty Principles (non-negotiable)
- Never label a product "Live" unless it genuinely works.
- Never invent products, fake prices, or fake statistics.
- Marketing copy uses general industry truths, never invented Twix-specific stats.
- Brand names (ClinicBot, CallBot, Shefa360) stay in Latin form in both English and Arabic views.

---

## Verification Stack — Current State

**Done:** LinkedIn (email domain, location, repost) · Facebook Page + Portfolio link · ad billing verified · Meta Pixel live site-wide · OpenCorporates · all social handles (YouTube, X, TikTok).

**In progress:** D-U-N-S — submitted via dnbuae.com, ~30-day passive clock running.

**Not started:** Meta Commerce Manager catalog upload (Step 10) · Ads (Step 11, blocked on Step 10).

**Deferred:** Instagram (face-selfie signup blocker, retry after Saudi return) · Threads (depends on IG) · Google Business Profile (shelved — shared office, no signage, high lock risk).

**Final step:** Reply to Meta Support ticket — last action only, after the full stack is complete.

## Standing Strategic Decisions — do not reopen
- License amendment (added Software Publishing, Computer Programming, Application Hosting, IT Consultancy) is DONE. The general software license fully covers healthcare software — no further amendment needed.
- "Start a digital business" / get-rich-quick products → OFF the Twix brand and catalog during the verification window. Revisit post-verification.
- Government-services brokering (freelancer documents, etc.) → NOT a Twix product.
- Quick-ship games or off-brand iOS apps → OFF during the verification window.
- Patient-facing free medical consultation → out of scope (regulatory exposure).
- Business email `info@twixdigital.com` on all accounts now; personal recovery email added after Meta approval.
- Bank account → postponed (RAKBANK RAKstarter in-person or Wio digital, decide later).

---

## Codebase State

### Repo
- GitHub: `adeldalmalki/twix-website` · branch: `master` · direct-to-master.
- Static HTML — no framework, no build step. All assets live at repo root.
- Hosted on Vercel, auto-deploy from `master`.
- Domain: `twixdigital.com` (Porkbun DNS).

### Pages — all bilingual EN/AR
| File | URL | Purpose |
|---|---|---|
| `index.html` | `/` | Homepage — hero, services, Shefa360 section, about, contact |
| `the-mark.html` | `/the-mark.html` | Brand mark and design story |
| `health-tool.html` | `/health-tool.html` | Free BMI / calorie / activity calculators (genuinely live) |
| `catalog.html` | `/catalog.html` | 11-product catalog page |
| `founder.html` | `/founder.html` | Dr. Adel Almalki founder page |

### Site conventions
- Bilingual pattern: `<span data-lang="en">…</span><span data-lang="ar">…</span>` everywhere visible.
- Design tokens: dark theme, parchment `#14100A` / surface `#1B1710`, gold family centered on `#E8C75A`, Cormorant Garamond for display/editorial, Inter for UI.
- Meta Pixel `985409237789459` ("Twix Web Pixel") embedded verbatim in every HTML page (appears exactly 2× per file).
- Cross-page link pattern: `<li><a href="/page.html"><span data-lang="en">…</span><span data-lang="ar">…</span></a></li>`
- Return CTA on sub-pages: "Return to the house" / "العودة إلى البيت" → `/`

### Current navigation (homepage, 8 links + lang toggle)
Product · Catalog · Health · Health Tools · Shefa360 · Founder · Contact · The Mark

### Catalog content (locked, 11 products)
1. ClinicBot — Live
2. CallBot — Live
3. Shefa360 — Coming soon (in development)
4. Appointment Reminder Service — Built on request
5. Patient Recall Service — Built on request
6. Post-Visit Feedback & Review Service — Built on request
7. Digital Intake / Pre-Check Service — Built on request
8. Waitlist & Cancellation Fill Service — Built on request
9. Prescription Refill Request Service — Built on request
10. Complaint & Issue Tracking Service — Built on request
11. Free Health Tools — Live (the calculators on `/health-tool.html`)

Pricing model: "Request a quote" (link → `/#contact`) for all custom products. Shefa360 → "Notify me." Free Health Tools → "Open the tools."

### Deferred / non-blocking
- Vercel apex domain DNS notice (yellow warning, non-blocking).
- TikTok name capitalization fix (field locked until May 28).
- TikTok Business account verification (after Meta verification).
- Phone mockup AR sub-line `شفاء ٣٦٠` on homepage — design call pending visual review.
- Catalog page product card images — deferred (Claude Design skipped for now).

### Known bugs (out of scope until verification done)
ClinicBot — hosted on Railway, Node.js/Express/Supabase, bilingual AI layer "Shorouq":
1. Double-message when AI-intercept and triage-flow respond simultaneously.
2. Premature remaining-request count in greeting.

---

## Verified UAE Documents (ready for Meta resubmission)
Certificate of Incorporation · Business License (amended) · Memorandum of Association · Register of Officers · Register of Shareholders · Register of UBO · Lease Agreement.

The original April rejection was caused by submitting Saudi freelancer documents instead of UAE company documents. Correct documents are now ready.

---

## Workflow Rules
- **Strategy Claude** (chat) writes specs and copy; never writes code or creates visuals.
- **Claude Code** (separate session) handles all file and git work.
- **Claude Design** handles all visual assets (currently skipped — revisit later if needed).
- User reviews and approves before anything is committed or pushed.
- One step at a time, sequentially.
- **English-only chat replies** (Arabic breaks the user's UI rendering).
- License amendment is **DONE** — do not ask about it.
- Honesty rule has come up repeatedly — hold it firmly and kindly.

---

## Verification Mode — Homepage Slimming (Session 9)

Nav reduced from 8 → 3 links: Catalog · Founder · Contact.
Hidden from nav (commented, files preserved): Product, Health, Health Tools, Shefa360, The Mark.

Homepage sections hidden (commented, source preserved):
- Inside Shefa360 (3 cards)
- Coming Soon — Shefa360 promo block
- The Atelier (5 service cards)
- The Invitation CTA
- The House Principle quote block
- Duplicate institutional logo strip (kept one)
- 0/0/0 counter strip (until JS counter verified)

Hero, Method, Physician's Desk, Who We Are, Contact all trimmed by ~50% in body copy.

Footer broken anchor links repaired. Legal block added on every page footer. Business meta tags added on every page <head>.

These are temporary verification-mode changes. Restore after Meta Business Verification approval.

---

*Last updated: end of session — homepage slimmed for Meta verification. Next: Meta Commerce Manager upload (Step 10).*
