# Year-End Workshop Costing & Fleet Performance Report — Advanced Implementation Plan

**Repository:** yohan114/9632  
**Company:** Edward & Christie (Pvt) Ltd — Central Workshop, Badalgama  
**Audience:** Directors, Operations, Mechanical Engineering, Workshop Management, Accounts and Internal Audit  
**Target:** 100-page core management report, with dynamic appendices extending beyond 100 pages  
**Currency:** LKR (Rs.)

---

## 1. Purpose and deliverables

Build a management-grade year-end report that explains where workshop and fleet money was spent, what the fleet earned or recovered, which assets consumed the most resources, why breakdowns occurred, how mechanics contributed, how the hydraulic section performed and what management should change next year.

Every important figure must be traceable to a source transaction, job card, asset, project/site, store, mechanic, invoice, attendance record, fuel slip or approved rate.

The completed feature must produce:

1. A 100-page core report with financial summaries, rankings, charts, explanations, reconciliations and sign-off schedules.
2. Dynamic detailed appendices that can extend beyond 100 pages for asset dossiers, job-card registers, fuel slips, stock ledgers, hydraulic invoice lines and supporting schedules.
3. A detailed Excel workbook with filters, rankings, reconciliations and source references.
4. A print-ready HTML/PDF report with contents, page numbers, repeating table headings, page breaks and approval signatures.
5. Drill-through from report figures to source records in WorkshopOne.
6. A versioned year-end snapshot. An approved report must not silently change when later transactions or corrections are entered.

## 2. Repository review — existing work to reuse

This plan extends the current WorkshopOne implementation. It is not a greenfield reporting application.

### 2.1 Existing repository structure

| Existing area | Repository path | Planned use |
|---|---|---|
| Report API routes | **src/routes/reports.js** | Extend existing year-end and vehicle-annual routes. |
| Annual report dataset | **src/db/repos/yearEndReportPostgres.js** | Reuse annual calculations and the 12-month reconciliation. |
| Current workbook and print builder | **src/lib/year_end_report_export.js** | Expand the existing 14-sheet workbook and print layout. |
| Monthly costing | **src/db/repos/monthlyCostReportPostgres.js** | Baseline for monthly totals and annual reconciliation. |
| Report integrations | **src/db/repos/reportsExtrasPostgres.js** | Connect new report datasets, exports and print views. |
| Fleet annual P&L/fuel logic | **src/db/repos/vehicleAnnualReportPostgres.js** | Reuse HR/KM basis, fuel norms, revenue validation and plausibility checks. |
| Single-asset annual P&L | **src/db/repos/singleVehicleAnnualReportPostgres.js** | Reuse fuel, maintenance, hire revenue and driver/other cost inputs. |
| Daily work/labour | **src/routes/dailywork.js**, **src/db/repos/dailyWorkLabourPostgres.js** | Source work dates, mechanic participation, hours and labour cost. |
| Attendance | **src/routes/attendance.js**, **src/db/repos/operationsRepo.js** | Source attendance, attended hours, absences and overtime. |
| Fuel | **src/routes/fuel.js**, **src/db/repos/fuelRepo.js**, **src/db/fuel_schema.sql** | Source fuel slips, litres, cost and meter evidence. |
| Hydraulic hose shop | **src/hydraulic/routes/**, including invoices, reports, jobProfit and labourBills | Source external income, internal consumption, line costs and invoice status. |
| Source data inventory | **sources/README.md** and **sources/** | Historical source completeness and reconciliation. |
| Database schema | **src/db/schema.sql**, **src/db/core_schema.sql**, workshop migrations | Verify actual columns and links before adding SQL. |

### 2.2 What the repository already supports

The current year-end endpoints are:

- GET /api/reports/year-end/summary
- GET /api/reports/year-end/export.xlsx
- GET /api/reports/year-end/print.html

Separate fleet and single-asset annual report endpoints also exist under /api/reports/vehicle-annual.

The annual report engine calls the monthly costing engine for all 12 months and builds annual totals from those datasets. Its stated reconciliation target is an annual total equal to the sum of the twelve monthly reports within Rs. 0.01.

The current Excel workbook has 14 sheets:

1. Executive Summary
2. Monthwise Matrix
3. Lubricants & Oils
4. Filters Annual
5. General Items
6. Repair Details
7. Service Details
8. Fleet Asset TCO
9. Project & Site Cost
10. Purchase & Suppliers
11. Salaries & Overheads
12. Tyres, Bat & Fab
13. Fuel & Hydraulic
14. Audit & Exceptions

The existing annual dataset already includes annual/monthly costs, quarterly totals, lubricant/filter/general-item schedules, repair and service details, asset TCO/Pareto, project/site attribution, purchasing and suppliers, payroll/overheads, WIP, a basic fuel annex, a high-level hydraulic aggregate and audit exceptions.

### 2.3 Gaps that this plan must close

| Requirement | Current baseline | Required extension |
|---|---|---|
| Lubricant Top 10 by grade | Annual lubricant schedules | Grade-wise litres/value, Top 10 assets per grade, monthly trend, usage rates and source drill-through. |
| Breakdown Top 10 by count and duration | Job cards and field-work records | Calculate duration from breakdown and work-done evidence; never use administrative job close date as actual downtime end. |
| Costliest job cards and repair/service assets | Repair/service details and fleet TCO | Separate Top 10 individual jobs, repair-only asset totals, service-only totals and combined maintenance. |
| Mechanic KPI | Attendance and daily work exist | Join attendance and mechanic participation; calculate job count, documented time, overtime, productivity and missing data. |
| Hydraulic outside income vs actual cost | Invoices, job-profit and labour-bill functions exist | Invoice/line-level revenue, materials, labour, direct cost, gross profit and margin by month. |
| Internal hose cost by asset | Internal hydraulic cost bridge exists | Reconcile hose jobs, type, size, metres, fittings and cost to canonical assets. |
| Fuel deviation Top 10 | Fuel norms and validation logic exist | Rank excess litres and LKR impact, with meter evidence and confidence level. |
| Vehicle operating P&L | Fleet and single-vehicle annual engines exist | Add requested operator cost rates, breakdown opportunity-loss bridge, fuel, maintenance and clear actual/estimated results. |
| 50–100+ page output | Current workbook is 14 sheets; print view is executive-level | Add pagination, narratives, charts, asset/job schedules and dynamic annexures. |
| Database mode | Current year-end routes require PostgreSQL mode | Confirm PostgreSQL as production requirement or implement/test SQLite support before enabling there. |

**Principle:** reuse existing costing and fleet calculation logic. Add dedicated calculations for missing requirements. Do not create a competing costing engine.

## 3. Report rules and financial definitions

These definitions must be approved and stored as report settings. The system must not silently choose accounting policy.

### 3.1 Financial year and cut-off

- Accept financial-year start and end dates as parameters.
- Current annual engine defaults to January–December; confirm whether this matches the company's accounting year.
- Display exact period, cut-off timestamp, workshop scope, generation time and report version.
- Include transactions by correct transaction/service/work date, not by later administrative close date.
- Flag late-entered transactions.

### 3.2 Canonical asset identity

- Use canonical asset_id as the joining key.
- Display registration, asset code, EC/fleet code, asset class, make/model, meter basis and project/site where available.
- Unresolved aliases must be exceptions; never silently merge different physical assets.
- Support one workshop, each individual workshop and all-workshops consolidated reports.

### 3.3 Two costing views — avoid double counting

**Asset/job management costing:** allocate job labour, parts, oil, hydraulic hoses/components, tyres, batteries and other attributable costs to the asset/job.

**Consolidated company/workshop costing:** count actual payroll and overhead once. If mechanic payroll is already included in salaries, do not add the same labour again merely because job cards also show labour allocation. Internal store transfers are not new company expenses.

Every cost line must belong to one primary bucket:

- Repair job parts/materials
- Repair job oils/lubricants
- Repair job general items
- Preventive service parts/filters/oils
- Direct non-job lubricant issues
- Direct non-job general consumables
- Internal hydraulic hose/component cost
- External hydraulic cost of sales
- Fuel and testing/workshop fuel
- Tyres/tubes
- Batteries
- Fabrication materials
- Direct labour allocation
- Actual payroll
- Workshop vehicles and field transport
- Indirect overheads/utilities
- Depreciation, insurance and statutory costs
- Other approved costs

Voided, rejected, reversed and returned transactions must be treated consistently. A GRN purchase and the later issue of that stock are not two operating expenses. Inter-store transfers must not become new purchases or consumption.

### 3.4 Revenue categories

Show three distinct concepts:

1. **External revenue:** confirmed third-party invoices and approved external work recoveries.
2. **Internal recovery:** charges to projects or internal departments. Useful for management but eliminated from consolidated company revenue.
3. **Estimated/derived revenue:** modelled using verified hours/km and an approved rate. Label it estimated, not invoiced income.

Plant hire must separate dry hire, wet hire, fully wet hire, standby/minimum, overtime and mobilization/demobilization where source data exists.

### 3.5 Evidence labels

Every material result must be labelled Verified, Calculated, Estimated, Incomplete or Not calculable. A missing value is not a true zero. Estimates must identify their source norm/rate.

## 4. Target 100-page report structure

Target approximately 100 A4 pages for the core report. The final count depends on selected workshop scope and the volume of records. Dynamic appendices can extend beyond 100 pages.

| Pages | Section | Content |
|---:|---|---|
| 1 | Cover | Company, workshop, year, confidentiality and report version. |
| 2 | Report control and approval | Period, cut-off, scope, generated by, signatures. |
| 3 | Contents and navigation | Sections, page numbers, annexures and glossary. |
| 4–8 | 1. Executive Summary & Financial Snapshot | KPI dashboard, financial bridge, risks and management actions. |
| 9–16 | 2. Workshop Cost Summary | Annual/month/quarter spend, cost categories, Top 10 jobs and assets. |
| 17–23 | 3. Lubricants & Oils | Grade totals, Top 10 assets per grade, monthly trend and consumption flags. |
| 24–30 | 4. Job Cards, Breakdowns & Downtime | Top 10 frequency/duration, event register, costliest jobs and root causes. |
| 31–36 | 5. Mechanics, Attendance & Productivity | KPI profiles, attendance, participation, hours and explanation. |
| 37–45 | 6. Hydraulic Hose & Hydraulic Repair | Outside income/cost/margin, inside vehicle cost, hose use and wastage. |
| 46–54 | 7. Fuel Management & Consumption | Fuel by asset/type, rate, Top 10 deviations and exceptions. |
| 55–69 | 8. Vehicle/Machine Annual P&L & Fleet Performance | Asset results, cost/hour/km, availability, utilization and repair/replace watchlist. |
| 70–75 | 9. Revenue, Hiring & Cost Recovery | Internal/external revenue, hire categories and workshop recoveries. |
| 76–81 | 10. Direct Costs, Payroll & Workshop Overheads | Direct costs, salaries, overheads, utilities and depreciation completeness. |
| 82–88 | 11. Inventory, Stock Verification & WIP | Stock reconciliation, physical variance, hose metres, SLOB and open WIP. |
| 89–92 | 12. Budget vs Actual & Rate Revision | Variances, commentary, next-year budgets and rates. |
| 93–100 | 13. Audit, Reconciliation & Management Action Annexures | Monthly reconciliation, exceptions, supporting schedules and sign-off. |
| 101+ | Dynamic appendices | Full fleet dossiers, detailed jobs, daily work, fuel slips, stock and invoices. |

### 4.1 Required charts

Every chart must have title, period, units, legend and written interpretation:

- Annual cost category mix and monthly stacked cost.
- Monthly and quarterly workshop expenditure.
- Top 10 individual job-card costs.
- Top 10 repair-cost assets and separate Top 10 service-cost assets.
- Lubricant litres/value by grade and Top assets per grade.
- Breakdown frequency vs downtime hours.
- Mechanic attendance vs documented productive hours.
- Monthly outside hydraulic income vs actual direct cost and gross margin.
- Internal hose cost by vehicle and hose type.
- Fuel litres, fuel cost and weighted average price/litre by month.
- Fuel deviation Top 10 by excess litres and LKR impact.
- Vehicle revenue vs operator, fuel and maintenance cost.
- Cost/hour or cost/km and availability vs utilization.
- Inventory variance/aging.
- Budget vs actual variance waterfall.

## 5. Detailed sections and calculations

### Section 1 — Executive Summary (pages 4–8)

Page 4 should show annual workshop cost, direct operating costs, indirect overhead/payroll, external income, internal recoveries, cost-recovery ratio, fuel cost/litres, hydraulic outside income/direct cost/margin, repair/service job counts, breakdown count/downtime, fleet availability/utilization, WIP count/value, unpriced lines and unresolved aliases.

Pages 5–6: explain the total-cost bridge and show asset/job allocation alongside consolidated company costs. Explain treatment of internal labour, internal hydraulic invoices and store transfers.

Pages 7–8: evidence-based commentary on largest cost changes, high-cost assets, verified downtime, fuel exceptions, hydraulic margin and data gaps. Auto-drafted commentary must be editable and management-approved. Do not infer poor mechanic performance from hours alone.

### Section 2 — Workshop Cost Summary (pages 9–16)

Include cost by month, quarter, workshop, project/site and category; Top 10 individual job cards; Top 10 repair-cost assets; Top 10 service-cost assets; Top 10 combined-maintenance assets; average repair/service costs; repair-to-service ratio; and previous-year comparisons where data exists.

Costliest job rows must show job number, asset, type, description, actual work dates, parts, oils, labour, external cost, total and project. Rank each job only once, regardless of its number of parts/work-log lines. Use frozen/reconciled job cost and list later approved adjustments separately.

### Section 3 — Lubricants & Oils (pages 17–23)

Show annual litres/quantity and value by product/grade, unit, average issue price and transaction count. For every grade, show Top 10 assets by litres and by cost. Also show overall Top 10, month-wise consumption, direct issue vs job/service-linked oils, store/job/voucher references and unusual consumption.

Formulas:

- Annual quantity = sum of valid issue quantities in the year.
- Annual value = issue quantity × transaction-date unit price, summed.
- Average price = annual value / annual quantity.
- HR asset consumption = issued quantity / verified hours.
- KM asset consumption = issued quantity / verified km × 1,000 (per 1,000 km).

Never compare litres/hour with litres/1,000 km. Compare assets against their own history or approved service quantity. Flag missing meter readings.

### Section 4 — Job Cards, Breakdowns & Downtime (pages 24–30)

**Mandatory rule: do not calculate breakdown duration using job-card administrative close date.**

Preferred breakdown start evidence:
1. Actual breakdown reported/start timestamp on breakdown/field-work record.
2. Actual repair work-start timestamp on a work-done entry.
3. First valid work date where timestamp evidence does not exist.

Preferred end evidence:
1. Actual working-again/restart timestamp on breakdown/field-work record.
2. Actual work-ended timestamp on work-done entry.
3. Last valid work-done date as date-only estimated fallback.

Never use closed_at, close_date or approval date as the actual return-to-work time. A machine can return to work before the card is closed for cost or paperwork reasons.

Inspect actual schema fields for job_daily_work and field-work records before writing SQL. If start/end/restart timestamps are missing, add work_started_at/work_ended_at or a dedicated breakdown-event record. Do not pretend date-only duration is exact hours.

Show Top 10 assets by breakdown count, by downtime hours and by downtime days; all events over 48 hours; breakdowns by month, asset class, project/site and cause; repeat failures; open events at year-end; MTTR/MTBF only when valid time and operating-unit evidence exists.

Each event row should identify event/job no, asset, breakdown reported time, repair start, working-again time, duration, project/site, root cause, mechanic(s), direct cost and evidence grade.

### Section 5 — Mechanics, Attendance & Productivity (pages 31–36)

Per mechanic show workshop, scheduled days, present-equivalent days, absence, half-days, approved leave, attended hours, overtime, distinct job cards participated in, work-done entries, documented job man-hours, labour cost, average logged hours per attended day, productive-hours ratio, job type mix, rework indicators and missing records.

Formulas:

- Attendance rate = present-equivalent days / scheduled working days × 100.
- Documented productive-hours ratio = job work hours / net attended hours × 100.
- Jobs participated = distinct job IDs per mechanic.
- Average job hours = documented hours / distinct jobs.
- Overtime ratio = approved OT hours / attended hours × 100.

Show highest documented job-hours and highest attendance-hours as separate rankings. Do not call the worker with the most hours the best mechanic without job complexity, rework, quality and safety evidence.

The repository source notes indicate old daily-work entries may name multiple mechanics while hours represent total crew hours. Split historical crew hours using the validated migration rule; do not multiply them by crew size.

### Section 6 — Hydraulic Hose & Hydraulic Repair (pages 37–45)

Separate external customer work from internal company fleet usage.

**Outside jobs:** invoice/job count, customer, invoice status, hose grade/size, metres, fittings, ferrules, adapters, sleeves, crimping and component repairs; gross invoiced value, discounts/credits, net confirmed revenue, material, direct labour, subcontract and other direct cost; gross profit and margin. Separate paid, outstanding, unbilled, draft, rejected, void, warranty and rework jobs. Cash received, if available, is separate from invoiced revenue.

**Internal jobs:** total internal hose jobs/metres/assemblies, hose grade/size, fittings/ferrules, asset, job card, site/project, material, crimping/direct labour and total asset cost. Show Top 10 assets by internal hose/component cost and internal warranty/rework.

Formulas:
- Gross profit = net confirmed external revenue − material cost − direct labour − subcontract − other direct cost.
- Gross margin % = gross profit / net confirmed revenue × 100.

Internal invoices are asset-cost allocations/management recovery, not external company income. Do not include them as external revenue in consolidated P&L.

Monthly comparison chart: outside net income, direct material, direct labour/subcontract, gross profit, margin and job count. Explain highest-income, highest-cost and weakest-margin months.

Reconcile hose stock: opening metres + purchases − valid usage − approved returns ± adjustments = closing book metres. Compare physical stock. Separate off-cut, damaged crimps, warranty rework and unexplained wastage. Any wastage threshold must be configurable and management-approved.

### Section 7 — Fuel Management & Consumption (pages 46–54)

By asset show code/registration/class, fuel type, annual litres/cost, slip count, weighted average LKR/litre, monthly litres/cost, actual operating hours/km, actual fuel rate, standard norm/source, expected litres, excess/under consumption and evidence grade.

Correct unit formulas:

- HR actual burn = valid litres / verified hours (L/hr).
- KM actual efficiency = verified km / valid litres (km/L).
- HR expected litres = verified hours × standard L/hr.
- KM expected litres = verified km / standard km/L.
- Excess litres = actual litres − expected litres.
- Deviation % = excess litres / expected litres × 100.
- Excess fuel impact = excess litres × weighted average valid issue price/litre.

Use existing fuel norm hierarchy and plausibility guards. Do not mix HR and KM formulas. Rank Top 10 by excess LKR impact, with secondary percentage ranking. Show excess litres; percentage alone can mislead on small samples. Exclude voided slips; flag duplicates, missing meter evidence, unallocated fuel and fuel transfers. Causes such as idling, leakage, usage conditions or allocation error are investigation prompts, not facts.

### Section 8 — Vehicle/Machine Annual P&L & Fleet Performance (pages 55–69)

Working-unit evidence order:
1. Validated running chart.
2. Confirmed hire bill actual units/meter.
3. Validated meter delta.
4. Fuel-derived units from approved norms, labelled estimated.
5. No evidence: not calculable.

Reuse vehicleAnnualReportPostgres.js. Keep contractual billed revenue separate from earned/fuel-validated revenue; never overwrite original bills with modelled values.

**Initial operator/driver cost rates requested:**
- HR asset: Rs. 650 per verified working hour.
- KM asset: Rs. 26 per verified working kilometre.

Treat them as cost deductions because the requirement describes operator/driver rates as deductions. Apply only the rate matching the asset meter basis. Store these in effective-dated settings, never hard-code them in SQL. Hire revenue must come from confirmed bills or a separately approved hire rate. If the owner intended these rates as revenue instead, the setting must be reclassified before report approval.

For each asset show confirmed billed revenue, earned/validated revenue, potential revenue only where a unit and approved rate exist, eligible breakdown loss, operator cost, fuel, repair/service, internal hydraulic cost, tyres/batteries, other direct costs, approved overhead allocation, actual operating result and cost/hour or cost/km.

Formulas:
- HR operator cost = verified hours × approved Rs. 650/hour.
- KM operator cost = verified km × approved Rs. 26/km.
- Total operating cost = operator + fuel + repair/service + internal hydraulic + tyres/batteries + other direct cost + allocated overhead.
- Actual operating result = confirmed/earned revenue − total operating cost.
- Potential breakdown revenue loss = eligible non-billable breakdown units × approved hire rate.

Show two results distinctly:
1. Actual/confirmed operating result.
2. Potential breakdown revenue loss, a management opportunity-cost metric, not a separate cash expense.

Breakdown revenue loss applies only where the hire policy says downtime is non-billable. If a bill already excludes that period, do not deduct it again.

Fleet KPIs: maintenance cost/hour/km; fuel cost/hour/km; operator cost/hour/km; total cost/hour/km; revenue/hour/km; net result/hour/km; breakdown count/downtime; mechanical availability; utilization; repeat-breakdown rate; repair-to-service ratio; repair/replace review flag.

Mechanical availability = (scheduled operating hours − mechanical downtime hours) / scheduled operating hours × 100. Utilization = verified operating hours / available hours × 100. Any repair/replace threshold must be management-approved and configurable; the report flags review candidates but must not automatically recommend disposal.

### Section 9 — Revenue, Hiring & Recovery (pages 70–75)

Separate internal project/site plant hire recovery, external third-party hire, dry/wet/fully wet hire, standby/minimum, overtime, mobilization/demobilization, workshop labour recovery, external repairs, hydraulic revenue, fabrication/machine-shop income and scrap/salvage recovery. Label external, internal, estimated and unbilled values. Eliminate internal recovery from consolidated company revenue.

### Section 10 — Direct Costs, Payroll & Overheads (pages 76–81)

Direct: spares, hydraulic materials, oils, attributable labour, tyres/tubes/batteries, subcontract repairs, mobile breakdown/towing and testing/workshop fuel.

Payroll/overheads: mechanics/technicians, supervisors/admin, overtime/allowances/employer contributions, utilities, facility repairs, PPE, gases/welding rods, cutting/grinding consumables, equipment maintenance, insurance, licences, inspections, depreciation and amortization.

Show every overhead source, amount, period and allocation basis. Possible bases include direct labour hours, machine hours, bay/floor usage or direct cost share, but management must approve the method. If depreciation/insurance/statutory data is absent, state “data not integrated” rather than invent a number.

### Section 11 — Inventory, Stock and WIP (pages 82–88)

By store/item class reconcile opening stock + receipts/purchases − issues − approved returns/adjustments ± transfers = closing book stock. Compare with physical quantity/value at year-end. Transfers must net to zero company-wide.

Include spares, lubricants, filters, general items, hoses/fittings, tyres/batteries and controlled tools where stock-valued.

Slow-moving/obsolete schedule: aging 0–90, 91–180, 181–365 and over 365 days; identify no movement over 12 months; link parts to disposed/inactive assets; show quantity, value, last movement and recommended action. Any write-down requires finance approval.

WIP: all open/in-progress/work-complete-awaiting-close/partial-close cards at actual year-end cut-off. Show accumulated parts, oil, general, external and labour costs, asset, project, job type, request/start/last-work dates and total WIP. Carry forward unfinished jobs; do not expense them as completed work merely because source transactions occurred during the year.

### Section 12 — Budget vs Actual and Next-Year Rates (pages 89–92)

Budget vs actual by month, quarter, workshop and category; LKR and percentage variance; Top overspends and savings; evidence-based explanations for exchange rate, imported spares, breakdown/overtime periods, fuel price and volume changes; next-year hire/operator/workshop labour/hydraulic rates; fuel/labour/parts sensitivity; owner, approval status and effective date. Never apply next-year rates to historical transactions.

### Section 13 — Audit and management actions (pages 93–100)

Include annual-vs-12-month reconciliation, gross/net and transfer elimination bridge, unpriced lines, unresolved aliases, missing work/breakdown timestamps, duplicate/unallocated/implausible fuel, hydraulic invoices with incomplete cost, WIP cut-off, physical stock/hose variances, source register, approval records and a management action tracker.

Each exception must have severity, source reference, owner, status and closure evidence. Any exception override requires a reason and audit record.

## 6. Data mapping and preflight

Use the current canonical sources first:

| Dataset | Preferred source | Key controls |
|---|---|---|
| Assets | core.assets | Canonical asset_id, meter basis, type and project. |
| Jobs and cost snapshots | Workshop job_cards, job_parts, job_labour, job_daily_work | job_id, asset_id, workshop, dates, frozen cost. |
| Breakdown events | job_daily_work and field-work/breakdown records | Reported/start, work-start, work-end and working-again timestamps. |
| Attendance | mechanic_attendance and attendance repository | Mechanic, date, shift, status, net hours and OT. |
| Lubricants | stock_ledger, core.products, service oils/job links | Product, txn date, asset/job/service, qty, transaction price, void/transfer. |
| Fuel | fuel_issues, running charts, meter readings, fleet bills/rates | Asset, date, litres, cost, type, unit basis and meter. |
| Hydraulic | invoices/lines, jobs, inventory, labour and payments | Invoice/line, asset bridge, internal/external, direct costs and status. |
| Inventory | GRN, MRN, issue, return, transfer, stock counts | Item/store, approved document, quantity, unit cost and cut-off. |
| Payroll/overheads | Attendance, payroll/allowances, overhead inputs | Employee/workshop, period, bucket, amount and allocation. |
| Hire revenue | Fleet bills and vehicle hiring revenue | Asset, period, units, rate, invoice status and project. |
| Budgets/rates | Current budget inputs or effective-dated rate tables | Year, workshop, category, approval and effective date. |
| Report snapshot | Audit logs and report-run record | Run ID, actor, options, version, cut-off, totals and approval. |

Preflight checks: invalid dates, unresolved aliases, missing assets/job types, duplicate documents, impossible quantities, unpriced items, missing fuel norms/meter basis, duplicate/unallocated fuel, hydraulic jobs without cost/classification, unmatched mechanics, daily hours beyond attendance, missing work/breakdown timestamps and non-reconciling stock.

Report status must be Unqualified, Qualified or Not Ready. Management approval must be blocked for material unresolved exceptions.

## 7. Backend and output design

Extend the existing year-end endpoints and Reports permission system. Proposed additional endpoints, subject to existing conventions:

- GET /api/reports/year-end/preflight
- GET /api/reports/year-end/breakdowns
- GET /api/reports/year-end/mechanics
- GET /api/reports/year-end/hydraulic
- GET /api/reports/year-end/fuel-deviations
- GET /api/reports/year-end/assets/:assetId
- POST /api/reports/year-end/runs
- POST /api/reports/year-end/runs/:runId/approve

Use one server-side calculation dataset for API, dashboard, PDF and Excel. Do not reimplement financial formulas in the frontend.

PDF/print requirements: A4 portrait/landscape as appropriate, repeating company/year/section headers, page number and total, run ID, generation date, contents, section anchors, page breaks, repeating table headers, non-split totals, units and signatures. Expand print HTML first. Only add a server-generated PDF binary if a supported headless browser/PDF runtime is available in production.

Expanded Excel workbook (proposed 32 logical sheets):

1. Report Control & Parameters
2. Executive Summary
3. Annual/Monthly/Quarterly Matrix
4. Workshop Comparison
5. Cost Category Summary
6. Top 10 Costly Jobs
7. Repair Job Register
8. Preventive Service Register
9. Breakdown Ranking
10. Breakdown Event Register
11. Lubricant by Grade
12. Lubricant by Asset
13. Mechanic KPI
14. Mechanic Attendance
15. Hydraulic Outside P&L
16. Hydraulic Internal Asset Cost
17. Hose Type/Length/Fittings
18. Hose Stock & Wastage
19. Fuel Annual Summary
20. Fuel by Asset
21. Fuel Deviation & Exceptions
22. Fleet Annual P&L
23. Asset Maintenance TCO
24. Project & Site Cost
25. Revenue & Recoveries
26. Payroll & Overheads
27. Inventory Reconciliation
28. Slow-Moving/Obsolete Stock
29. Open WIP
30. Budget vs Actual
31. Audit & Data Exceptions
32. Source Transaction Register (optional, scope-filtered)

Approved report versioning should record run ID, period, workshop, version, data cut-off, creator, preflight status, exception counts, annual totals, reconciliation results, reviewed/approved users and revision reason. Approved snapshots must remain immutable; corrections create a new version.

## 8. Implementation phases

**Phase 0 — Reporting rules and data dictionary**
Confirm financial year, internal recovery, Rs. 650/hour and Rs. 26/km classification, hire rates, non-billable downtime policy, downtime calendar, crew-hour split, overhead allocation, stock valuation and fixed-asset/insurance sources. Deliverable: approved definitions and source map.

**Phase 1 — Annual engine and reconciliation**
Verify 12-month calculations, annual bridge, gross/net treatment for oils/filters/general items, internal labour, transfers and void/reversal handling. Add preflight and snapshot metadata. Deliverable: reconciled annual dataset.

**Phase 2 — Breakdown and mechanic KPI**
Inspect work-done and field timestamps; add actual start/end/restart data if absent. Implement downtime without administrative close date, breakdown rankings and attendance-linked mechanic metrics. Deliverable: auditable breakdown and mechanic annexures.

**Phase 3 — Hydraulic profitability**
Join invoice lines, inventory cost, labour, asset bridge and status. Classify outside/inside/warranty/rework/void/draft/unbilled. Add outside monthly gross margin, internal vehicle cost and metre/wastage reconciliation. Deliverable: hydraulic P&L and fleet-cost schedules.

**Phase 4 — Fuel deviation and vehicle P&L**
Reuse fuel norm/unit validation. Add excess litres/LKR Top 10, effective-dated operator rates, per-asset P&L and breakdown loss with double-deduction protection. Deliverable: fuel and asset operating results.

**Phase 5 — Inventory, overheads, WIP and budgets**
Add year-end stock reconciliations, aging, WIP as of cut-off, overhead/depreciation sources, budget variances and next-year scenarios. Deliverable: financial control annexures.

**Phase 6 — Report layout/export**
Build charts, narrative, 100-page target layout, page numbering, contents, signatures, dynamic appendices and expanded workbook from one dataset. Deliverable: management report, Excel and print/PDF output.

**Phase 7 — Acceptance and sign-off**
Test against a closed period, compare finance/monthly totals, sample-check job costs, breakdown timestamps, fuel, hydraulic invoices and attendance. Resolve exceptions and freeze snapshot. Deliverable: approved report version with audit evidence.

## 9. Acceptance tests

**Financial:** annual total equals twelve monthly reports within Rs. 0.01; quarters reconcile; internal labour/hose/transfers/purchase-issue are not double-counted; every line has bucket/source; job snapshots reconcile or show adjustment.

**Breakdowns:** close date is never downtime end; timestamps match evidence; date-only duration is estimated; open events use cut-off; Top 10 matches sample records.

**Mechanics:** attendance and job hours separate; distinct job count not inflated by rows; crew hours not multiplied; leave and shift rules respected; missing records visible.

**Hydraulic:** draft/void/rejected/warranty/rework classified; external income separate from internal recovery; direct costs and margin reconcile; internal cost maps once; hose metres reconcile or exception.

**Fuel/vehicle P&L:** HR/KM formulas correct; void/duplicate slips handled; missing norms not zero; deviation has excess litres and LKR impact; Rs. 650/hour and Rs. 26/km applied to correct basis; breakdown deduction not duplicated; estimates distinguished from confirmed revenue.

**Report/security:** all core pages render; annexures paginate beyond 100; Excel and PDF totals match; workshop and report permissions enforced; payroll data restricted; approved snapshots immutable; revisions create audited new versions.

## 10. Management actions and owner decisions

The report should end with actions for repeated breakdowns, repair/replace candidates, fuel/lubricant exceptions, mechanic training/resources/workload, hydraulic margin, stock write-down/reorder, suppliers/subcontractors, rates and process/data controls. Each action needs an owner, priority, due date, impact if known, approval and closure evidence.

Confirm before final sign-off:

1. Financial year: January–December or another period?
2. Are Rs. 650/hour and Rs. 26/km operator/driver **cost rates**? This plan treats them as costs.
3. Are confirmed rental bills the actual revenue basis, with approved hire rates used only for estimates?
4. Which breakdown periods are non-billable under hire policy?
5. Should downtime use 24-hour elapsed time, scheduled shift hours or project operating hours?
6. Which overhead allocation basis is approved?
7. Which stock valuation method is authoritative?
8. Where are depreciation and insurance schedules maintained?
9. Which labour/overhead components belong in hydraulic direct cost?
10. Should every asset dossier be printed, or only high-cost/high-risk dossiers with the full fleet register in Excel?

## 11. Recommended build order

1. Confirm financial rules and source mapping.
2. Protect annual/monthly reconciliation.
3. Implement breakdown duration from work-done evidence.
4. Add mechanic attendance/productivity analysis.
5. Expand hydraulic outside/inside costing.
6. Add fuel deviation rankings.
7. Finalize vehicle P&L and operator cost settings.
8. Complete inventory, WIP, overhead and budget schedules.
9. Build the 100-page report and expanded Excel workbook.
10. Validate, approve and freeze the year-end snapshot.

**Core engineering principle:** one calculation dataset, one financial definition and multiple outputs. Dashboard, PDF, Excel and per-vehicle dossier must not maintain competing formulas for the same figure.
