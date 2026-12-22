# Fuel-Confirmed Working Vehicles & Machinery Report — Advanced Implementation Plan

**Repository:** yohan114/9632  
**Report name:** Fuel-Confirmed Working Fleet Register  
**Suggested application location:** Fuel → Reports  
**Audience:** Directors, Transport Manager, Project/Site Managers, Fuel Controller, Workshop/Plant Engineer and Internal Audit  
**Primary rule:** Include an asset in the working-fleet list when at least one valid, positive-litre fuel issue is recorded against that vehicle/machine at any project/site on any day within the selected reporting period.

---

## 1. Objective

Create a dedicated report that lists all vehicles and machinery that received fuel during a selected period, regardless of which project/site they were at or which fuel tank supplied them.

The report must answer:

- Which vehicles and machinery received fuel during the selected period?
- On which dates did each asset receive fuel?
- At which project/site was each asset operating, and where was the fuel dispensed?
- How many unique assets received fuel at each site and on each day?
- How many unique vehicles and how many machinery units were active in the period?
- How many fuel issue slips and litres were recorded for each asset?
- What are the first and last fuel issue dates and the latest recorded meter readings?
- Does a running chart, daily condition or work record independently confirm that the asset worked?
- Which fuel issues have missing asset/site identity or conflicting operational evidence?

The primary report is a **fuel-activity-based fleet register**, not a general list of all registered assets. Assets with no valid fuel issue in the selected period must not appear in the main working-fleet list.

### Important definition

A valid fuel issue proves that fuel was dispensed/recorded for an asset. It does not, by itself, prove that the asset performed productive work on that exact date. Therefore the report must show two separate statuses:

1. **Fuel-confirmed active:** at least one valid fuel issue exists during the selected period.
2. **Operation verified:** a running chart, daily condition, daily work record or other reliable operational record confirms work. Where only a meter change between two readings is available, label it as interval evidence, not proof of work on one exact day.

This distinction keeps the report useful without overstating what the underlying data proves.

---

## 2. Repository review — existing capabilities to reuse

This report should extend the existing Fuel module and reporting architecture.

### 2.1 Relevant existing files

| Existing area | Repository path | How to reuse it |
|---|---|---|
| Fuel routes and access | **src/routes/fuel.js** | Add the working-fleet report endpoints and use the existing Fuel Reports access checks. |
| Fuel issue creation and list logic | **src/lib/fuel/issue.js** | Reuse the issue identity, valid issue, correction and voiding rules. |
| PostgreSQL fuel issue logic | **src/lib/fuel/async_issue.js** | Keep the PostgreSQL implementation consistent with the existing asynchronous engine. |
| Fuel site/tank security | **src/lib/fuel/scope.js** and **src/db/repos/fuelRepo.js** | Apply site/tank scope to all report queries and exports. |
| Fleet Directory | **GET /api/fuel/fleet-directory** in **src/routes/fuel.js** | Reuse vehicle display, category and asset identity conventions, but do not rely on its current all-time aggregate for this date-filtered report. |
| Fuel issue register | **GET /api/fuel/issues** | Reuse date, project/site, asset, source and fuel-type filter concepts. |
| Fuel issue types | **shared/types/fuel.ts** | Reuse FuelIssue and asset display field conventions. |
| Historical site attribution | **src/lib/site_attribution.js** | Reuse point-in-time project/site attribution and strict project/site filter validation. |
| Site summary and fuel timelines | **src/lib/billing/site_summary.js**, **src/db/repos/siteSummaryPostgres.js**, **src/lib/billing/fuel_timeline.js** | Reuse SLST date handling, non-machine fuel-row filtering, project attribution patterns and site-day concepts. |
| Fuel and meter schema | **src/db/fuel_schema.sql**, **src/db/schema.sql**, **src/db/postgres_schema.sql** and migrations | Verify exact database field names and history relationships before creating report queries. |
| Fuel UI | **public/modules/fuel_operations.js**, **public/modules/transport_fuel.js** | Add an entry point for Working Fleet Register under Fuel Reports. |

### 2.2 Existing database evidence

The current fuel system contains useful fields on fuel issue records, including:

- asset_id
- asset_code
- vehicle_ref
- issue_no
- issue_date
- fuel_type / fuel_kind
- litres
- unit_price
- total_price / cost fields in cents
- meter_reading
- meter_type
- driver_name / recipient
- source_tank_id / bulk_tank_id
- source_project_id
- target_project_id
- project_id
- fuel_request_id
- running_chart_no
- pump_location / station information
- is_voided / voided
- issue source and notes

The system also has:

- core.assets with asset code, registration, category/type, ownership, status, meter type and current project/site.
- core.projects and core.sites.
- core.fuel_tanks with tank-to-project relationships.
- core.fleet_asset_assignments for dated vehicle deployment history.
- core.fleet_vehicle_allocations for allocation records.
- Running chart entries, meter readings and existing operational records.

The source code already uses an isNonMachineFuelRow filter in the site-summary implementation to prevent transfer/correction/special rows from being treated as machine consumption. Reuse its validated exclusion rules rather than writing an unrelated second definition.

### 2.3 Existing Fleet Directory limitation

The current Fuel Fleet Directory aggregates fuel issues across all time and returns an asset directory that can also contain vehicles with zero fuel issues. It returns only the first 300 filtered rows.

The new report must not use that endpoint's result as its full working-fleet register. It needs:

- User-selected date range.
- Valid fuel-issue qualification.
- Only assets with at least one valid issue in the period.
- All matching rows, with server-side pagination for the interactive page.
- Complete untruncated exports.
- Historical site attribution by issue date.

---

## 3. Business rules: what counts as a working vehicle/machine?

### 3.1 Main inclusion rule

An asset qualifies for the main report if at least one fuel issue satisfies all of the following:

1. The issue date falls within the selected inclusive start/end date range.
2. The issue is not voided or reversed.
3. The issued litres are greater than zero.
4. The issue is linked to a canonical asset ID, or a validated asset-code/registration resolver can safely match it to one.
5. The asset is a real vehicle, machine or eligible powered equipment item in the company asset register.
6. The row is not a tank transfer, stock adjustment, pump correction, laboratory entry or another non-machine/sentinel record.

Do not require the asset to be active today. If an asset received valid fuel during the selected historical period but has since been sold, disposed or decommissioned, retain it in the historical report and show its current lifecycle status.

Do not require a hire bill or job card for inclusion. The purpose is to identify fuel-confirmed fleet activity, including assets working at sites where hire billing or job-card evidence may not exist.

### 3.2 Exclusion and exception rules

Exclude from the main working list:

- Voided or reversed fuel issues.
- Fuel transfer between tanks where the record is not a genuine asset fuel issue.
- Transfer/correction/special sentinel codes and non-machine rows identified by the existing validated exclusion logic.
- Zero or negative litres.
- Unmatched non-asset fuel entries.

Do not silently delete excluded records from audit visibility. Show counts and reasons in a separate exception schedule.

If an asset code or vehicle reference cannot be resolved to one canonical asset, place it in **Unmatched Fuel Asset Exceptions**. Do not create a fake asset or merge it with another vehicle based only on similar text.

### 3.3 Owned, hired and third-party assets

Include all valid fuel-issued assets by default, but label ownership:

- Company-owned
- Hired/leased
- Third-party/other, if explicitly recorded
- Ownership unknown

Provide an optional ownership filter. Do not exclude hired assets automatically: a hired machine may receive company fuel and should remain visible in the fuel-activity report.

### 3.4 Fuel issue versus working status

Use these status labels:

| Status | Meaning |
|---|---|
| FUEL-CONFIRMED | Valid fuel issue in the selected date range. |
| WORK-VERIFIED-SAME-DAY | Fuel issue plus independent same-day operational evidence. |
| WORK-VERIFIED-INTERVAL | Meter/running evidence confirms activity between readings, but not necessarily on the issue date. |
| FUEL-ISSUED-ONLY | Valid fuel issue, but no linked operating evidence found. |
| CONDITION-CONFLICT | Fuel issue exists while an operational record says breakdown, idle or not working for that date. |
| SITE-UNRESOLVED | Asset qualifies but the historical operating site cannot be confidently resolved. |
| ASSET-UNMATCHED | Fuel issue does not map safely to a canonical asset. |

Every fuel-issued asset remains in the fuel-confirmed list even when it has a warning or incomplete operating evidence. Warnings must not silently remove a fuel issue from the report.

---

## 4. Site attribution — distinguish where fuel came from and where the asset worked

This is a critical part of the report.

A vehicle may be deployed at Site A but receive fuel from a bowser/tank belonging to Site B. If the report uses only the tank's project, it may incorrectly say that the vehicle worked at Site B.

Therefore, show two separate location fields:

### A. Operating project/site

This answers: **Where was the vehicle or machine deployed/working on the fuel issue date?**

Use this attribution precedence:

1. Explicit target_project_id recorded on the fuel issue.
2. The issue's operational project_id where it represents the destination/working project.
3. A dated fleet_asset_assignments record covering the issue date.
4. A dated asset movement/deployment record, if the assignment source is incomplete.
5. Validated legacy allocation/site evidence for that period.
6. Unresolved — do not use the current project as a historical fact.

Where the existing site_attribution.resolveSiteAtDate helper can resolve the historical deployment, reuse its precedence and point-in-time behaviour. Check PostgreSQL parity before using it directly in a PostgreSQL report repository.

Show the attribution source and confidence:

- Explicit issue destination
- Dated assignment
- Dated movement
- Validated allocation
- Unresolved

### B. Fuel dispensing/source location

This answers: **Where was the fuel physically issued from?**

Show:

- Source tank/bowser ID and name.
- Source tank's project.
- Pump location/station name.
- Issue source/type.
- Source project where recorded.

Do not treat the source tank's project as the vehicle's operating site. It is the fuel-supply location.

### C. Project and sub-site

Where a project has sub-sites, show both project and sub-site. If the fuel issue schema only contains a project ID and the dated assignment has no reliable sub-site, show the project and mark sub-site as not recorded. Do not infer a sub-site from the vehicle's current location.

### D. Multiple locations on one day

If the same asset has valid fuel issues at two different operating sites on the same date:

- Preserve both site-specific issue records.
- Show a multi-site-day warning.
- Count the asset once in the company-wide distinct-asset count for that date.
- Count it once under each relevant site in the site-wise register.
- Do not double-count its fuel litres or issue values when producing the company-wide total.

---

## 5. Report structure

This report is a dynamic operational register; its printed page count depends on the date range and number of issues. It does not need a fixed 50/100-page target.

### Section 1 — Report Control & Filters

Display:

- Report name.
- Selected start and end dates.
- Selected project/site or All Sites.
- Asset category filter.
- Fuel type filter.
- Ownership filter.
- Report generated date/time.
- User and access scope.
- Report run ID and source cut-off.

Default date range should be configurable. Recommended defaults are the current calendar year or the current financial year once the company confirms the financial-year settings.

### Section 2 — Working Fleet Executive Summary

Top-level indicators:

- Total unique fuel-confirmed assets.
- Unique vehicles.
- Unique machinery/equipment.
- Total asset-days.
- Total site-specific asset-days.
- Number of projects/sites with fuel activity.
- Total fuel issue slips.
- Total fuel litres.
- Total fuel cost.
- Average litres per issue.
- Average active assets per day.
- Assets with same-day operation evidence.
- Assets with fuel issue only.
- Assets with conflicting breakdown/idle condition.
- Unmatched fuel asset count.
- Unresolved operating-site count.

Definitions:

- **Unique fuel-confirmed assets:** count distinct canonical asset IDs with at least one valid fuel issue in the selected period.
- **Asset-days:** count distinct asset ID + SLST calendar date combinations.
- **Site asset-days:** count distinct asset ID + SLST date + operating project/site combinations.
- **Active days per asset:** count distinct issue dates, not fuel slip count.

A vehicle receiving three fuel issues on one date is still one active asset-day. It has three issue slips.

### Section 3 — Complete Daily Working Fleet Register

This is the central report.

Create one summarized row per **asset + issue date + operating site**. Aggregate multiple valid fuel slips for the same asset/site/date but preserve their slip details for drill-through.

Required columns:

| Field | Description |
|---|---|
| Date | Sri Lanka local issue date (Asia/Colombo). |
| Project | Operating project for that date. |
| Site | Sub-site where reliably available. |
| Asset code | Canonical fleet code. |
| Registration | Vehicle registration, where applicable. |
| EC/fleet code | Company equipment code. |
| Asset category/type | Truck, excavator, roller, generator, light vehicle, etc. |
| Make/model | Asset master information. |
| Ownership | Company-owned, hired or other. |
| Fuel type | Diesel/petrol/other fuel type. |
| Issue count | Number of valid slips for the asset/site/day. |
| Total litres | Sum of valid issue litres. |
| Total fuel cost | Sum of valid issue costs. |
| Meter reading | Latest valid reading at issue time. |
| Meter type | Hours or KM. |
| Operator/driver | Name recorded on issue. |
| Issue numbers | All relevant fuel issue references. |
| Fuel source | Tank/bowser/pump location. |
| Operating evidence | Same-day/interval/none/conflict. |
| Status | Fuel-confirmed and operational evidence classification. |

Provide filters for date, project/site, asset code, registration, asset type, fuel type, ownership and status.

### Section 4 — Unique Working Vehicles & Machinery List

This is the management master list for the selected period. Each asset appears **once only**, regardless of how many dates or sites it received fuel at.

Columns:

- Serial number.
- Asset code.
- Registration.
- EC code.
- Vehicle/machinery type.
- Make/model.
- Ownership.
- Current lifecycle status.
- First fuel issue date in the selected period.
- Last fuel issue date.
- Number of distinct fuel issue days.
- Number of sites/projects visited.
- Number of issue slips.
- Total fuel litres.
- Total fuel cost.
- Average litres per issue day.
- Latest recorded meter reading and unit.
- Latest recorded driver/operator.
- Operation evidence status.
- Historical site list.

Sort options:

- Asset code.
- Most active days.
- Most recent fuel issue.
- Highest fuel litres.
- Highest fuel cost.
- Number of sites visited.
- Vehicle/machinery category.

This sheet/list is the answer to: **“List all vehicles and machinery that received fuel and were active during the selected period.”**

### Section 5 — Site-Wise Working Fleet Register

For each project/site show:

- Project/site name and code.
- Distinct vehicles fuelled in the selected period.
- Distinct machinery/equipment fuelled.
- Total unique assets.
- Distinct active days.
- Fuel slips.
- Litres.
- Fuel cost.
- First and last fuel activity dates.

Under each site, list the assets that received fuel there, with their first/last date, active days, issue count, total litres and cost.

A site-wise register must use the historical location associated with the transaction date. Do not group all past records using the asset's current project.

### Section 6 — Day-Wise Site Activity Summary

Provide a calendar-style daily view:

| Date | Site/project | Vehicles | Machinery | Total unique assets | Fuel slips | Litres | Fuel cost |
|---|---|---:|---:|---:|---:|---:|---:|

Selecting a date/site opens the corresponding asset rows and fuel slip references.

This makes it possible to answer:

- Which machines were fuelled at Galagedara on a selected date?
- Which vehicles received fuel at Badalgama on that day?
- How many separate assets received fuel across all sites?
- Which assets received fuel at more than one site on the same day?

### Section 7 — Vehicle vs Machinery Classification

Separate the report into:

1. Road vehicles.
2. Heavy earthmoving/construction machinery.
3. Lifting/concrete equipment.
4. Generators/compressors and powered equipment.
5. Other eligible fuel-consuming assets.
6. Hired/leased fleet.

Use the asset master category/type and approved asset classification rules. Do not guess classification from vehicle code alone where the asset master is incomplete. Show unclassified assets in an exception section.

### Section 8 — Operational Evidence Cross-Check

Where source data exists, compare fuel issue days against:

- Running chart entries.
- Fuel meter readings.
- Meter-reading history.
- Daily operational condition (RUNNING / BREAKDOWN / IDLE).
- Daily work/job activity where appropriate.
- Field breakdown/workshop records.
- Site deployment/assignment history.

Show:

| Asset | Date | Fuel issue | Running chart | Daily condition | Work record | Result |
|---|---|---|---|---|---|---|

Rules:

- Same-day positive work hours/km or an explicit RUNNING record can support same-day operation.
- A breakdown/idle record on the same date as fuel issue creates a conflict to review; it does not automatically prove fraud or invalid fuel.
- A meter increase between two readings supports interval activity, not necessarily work on the exact fuel issue date.
- If no supporting record exists, show FUEL-ISSUED-ONLY.
- Never invent a running-hour/km value from the fuel volume alone in this working-fleet register.

### Section 9 — Fuel and Site Exceptions

Include:

- Fuel issue with missing canonical asset ID.
- Asset code/registration mismatch.
- Unresolved operating project/site.
- Source tank project differs from operating project.
- Multiple site attribution on the same date.
- Fuel issued while status is BREAKDOWN or IDLE.
- Fuel issue without same-day operating evidence.
- Missing meter reading or meter-fault declaration.
- Duplicate import/issue reference.
- Void/reversal/correction history.
- Non-machine transfer/adjustment rows excluded from the main fleet count.

Show counts by exception type, issue reference, asset/site, litres/value where relevant, reason and review status.

### Section 10 — Registered Fleet Without Fuel Activity (optional reconciliation)

This must be separate from the main working-fleet register.

List assets in the fleet master with no valid fuel issue during the selected period. This can help management identify parked/disposed assets, electric equipment, hired equipment fuelled externally, assets with missing fuel records or assets that genuinely did not operate.

Do not label these assets as working. Their status is **No fuel activity recorded in the selected period**.

---

## 6. Date, location and aggregation rules

### 6.1 Date handling

- Use Sri Lanka local dates (Asia/Colombo) consistently.
- The selected start/end dates are inclusive.
- An issue near midnight must be assigned to the correct local calendar date.
- Keep the original timestamp and normalized local date available for audit.
- Avoid server-local timezone assumptions.

### 6.2 Daily aggregation

Daily asset/site row key:

**Canonical asset_id + local issue date + operating project/site ID**

Aggregate valid issue rows by this key:

- Issue count = count of valid fuel issues.
- Litres = sum of valid litres.
- Fuel cost = sum of valid issue costs.
- Latest meter = latest valid issue meter for the asset/site/date, with timestamp ordering.
- Driver/operator = list of distinct recorded names or latest recorded recipient; do not randomly choose one if several are recorded.

Company-wide daily unique asset count must use distinct asset IDs across all sites, not sum the site counts. An asset present at two sites on one day is one company-wide asset but appears in both site details.

### 6.3 Unique period asset summary

One row per canonical asset:

- First issue date = minimum valid issue date.
- Last issue date = maximum valid issue date.
- Active fuel days = distinct local issue dates.
- Sites visited = distinct resolved operating project/site IDs.
- Issue count = all valid issue rows.
- Total litres/value = sum of valid issue rows.
- Latest meter = most recent valid reading by timestamp, not maximum numeric meter value.
- Latest driver/operator = latest recorded name by issue timestamp.

Do not calculate a last meter using MAX(reading), because meter corrections/replacements can make a higher reading occur earlier or be invalid.

---

## 7. Site attribution and historical movement implementation

The system already contains point-in-time site attribution and dated asset assignment concepts. Use these rather than the asset's current site for all historical records.

Recommended report data model:

- operating_project_id / operating_project_name
- operating_site_id / operating_site_name
- operating_site_source
- fuel_source_project_id / fuel_source_project_name
- fuel_source_tank_id / fuel_source_tank_name
- pump_location
- site_confidence

Do not collapse these fields into one ambiguous site column.

For a legacy issue where the explicit operating project is missing, use dated assignment history and existing validated site-attribution routines. If only the source tank can be identified, show the dispensing project but leave the operating project unresolved unless another valid source confirms it.

---

## 8. API, frontend and export design

### 8.1 Suggested API endpoints

Add a dedicated report route family under the existing Fuel Reports permissions:

- GET /api/fuel/working-fleet/summary
- GET /api/fuel/working-fleet/daily
- GET /api/fuel/working-fleet/assets
- GET /api/fuel/working-fleet/sites
- GET /api/fuel/working-fleet/exceptions
- GET /api/fuel/working-fleet/export.xlsx
- GET /api/fuel/working-fleet/print.html

Common query parameters:

- fromDate
- toDate
- projectId / siteId
- category
- ownership
- fuelType
- assetSearch
- operationStatus
- page
- pageSize
- sortBy
- sortDirection

The project/site parser must reject invalid filters explicitly. An invalid site filter must return an error/empty result, never silently return all sites.

### 8.2 Access control

Use existing Fuel Reports permission/capability patterns and fuel tenancy rules.

- Site-scoped fuel users can only see their permitted site/tank records.
- Users with all-sites permission can see consolidated fleet activity.
- Export and print endpoints must apply the same scope as the interactive page.
- Do not allow a user to bypass site scope by passing a different project ID in the URL.
- Keep fuel cost visibility aligned with the user's existing permission level.

### 8.3 Frontend page

Add a new report page under Fuel → Reports named **Working Vehicles & Machinery** or **Fuel-Confirmed Working Fleet**.

Page layout:

1. Top filters: from/to date, site/project, category, ownership and fuel type.
2. KPI cards: unique active assets, vehicles, machines, active days, sites, litres and fuel cost.
3. Tabs:
   - Daily Working Register
   - All Working Vehicles & Machinery
   - Site-Wise Fleet
   - Day-Wise Site Summary
   - Operation Verification
   - Exceptions
4. Search and sorting.
5. Click an asset to open the existing vehicle/fuel 360 profile.
6. Click a fuel issue number to open the original issue record.
7. Export Excel and Print/Save as PDF.

Do not hard-limit the report to the first 300 assets. Use server pagination for screen display, but exports must include every matching record.

### 8.4 Excel workbook

Recommended sheets:

1. Report Summary
2. Unique Working Fleet List
3. Daily Asset-Site Register
4. Site-Wise Fleet Summary
5. Daily Site Summary
6. Vehicle Register
7. Machinery Register
8. Operating Evidence Cross-Check
9. Fuel Exception Register
10. No Fuel Activity (optional fleet reconciliation)
11. Source Fuel Issue Register

All sheets must use the same filtered report dataset and reconcile to the same total counts/litres/cost. The source issue register preserves one row per fuel issue; summary sheets aggregate without duplicating litres.

### 8.5 Print/PDF

- A4 landscape for wide daily registers.
- Portrait for summary and explanation pages.
- Repeat column headings on page breaks.
- Show selected period, filters, generation time and run ID.
- Page numbers and report title in the footer.
- Provide site-wise and date-wise grouping.
- Include all matching records; use dynamic pagination rather than one very long unbroken table.

---

## 9. Data and query architecture

Recommended to add a dedicated report repository/service instead of expanding the old Fleet Directory SQL into a single large query.

Possible implementation files:

- PostgreSQL report repository: **src/db/repos/workingFleetFuelReportPostgres.js**
- SQLite report service/repository: **src/lib/fuel/working_fleet_report.js** or a matching repository following current project conventions.
- Route integration: **src/routes/fuel.js**
- Frontend page/module: **public/modules/fuel_operations.js** or a dedicated **public/modules/working_fleet_report.js**
- Type contracts: **shared/types/fuel.ts**
- Tests: dedicated **test/working_fleet_fuel_report*.test.js**

### 9.1 Calculation pipeline

1. Validate date range, project/site filters, page options and permission scope.
2. Load valid fuel issue rows within the date period.
3. Exclude voided/reversed/transfer/non-machine rows according to the existing validated rules.
4. Resolve canonical asset identity.
5. Resolve operating location and fuel-source location separately.
6. Normalize each issue timestamp to SLST date.
7. Aggregate to asset + date + operating site.
8. Aggregate again to one unique period row per asset.
9. Cross-check against running charts, meter entries, daily condition and work records.
10. Build site/day summaries and exceptions.
11. Reconcile summary totals to source issue rows.
12. Return paginated screen results or full Excel/print export.

### 9.2 Query performance

- Filter by indexed issue date before joining all asset/location details.
- Add/verify indexes for valid fuel issues by issue_date, asset_id and project attribution where needed.
- Avoid N+1 asset/site lookups.
- Use batched queries and preloaded asset/project/tank maps.
- Apply pagination only after the correctly filtered/aggregated dataset is built.
- Avoid a fixed 300-row report cap.
- Add a configurable maximum date-range/row export guard only if needed for safe server operation; explain the limit to users rather than silently truncating.

### 9.3 Report run and audit metadata

Record:

- Report run ID.
- Selected period and filters.
- User and permission scope.
- Source-data cut-off.
- Generated time.
- Total qualifying issue rows.
- Unique assets and asset-days.
- Site count.
- Total litres/cost.
- Exception counts.
- Report version.

The live screen can show current data, but exported approved reports should preserve their filter parameters and generation metadata for later audit.

---

## 10. Implementation phases

### Phase 0 — Confirm business meaning and reporting scope

Confirm whether the report should include all fuel-receiving company/hired assets or only company-owned fleet. Confirm default date range and whether the site should mean the machine's operating site, the fuel tank's project, or both.

**Deliverable:** Approved report definition and status labels.

### Phase 1 — Validate data and site attribution

- Inspect current PostgreSQL and SQLite schemas.
- Verify fuel issue columns and indexes.
- Verify tank-to-project mapping.
- Verify dated asset assignments/movements.
- Verify the existing non-machine/transfer exclusion logic.
- Test the difference between operating project and source fuel location.
- Test SLST date conversion.
- Identify historical unlinked or unmatched issue rows.

**Deliverable:** Data map, attribution rules and preflight exception list.

### Phase 2 — Build the report calculation engine

- Valid fuel issue query.
- Canonical asset matching.
- Point-in-time operating site resolution.
- Fuel source location resolution.
- Daily asset/site aggregation.
- Unique period asset aggregation.
- Site/day summaries.
- Operation-evidence cross-check.
- Exception classification.

**Deliverable:** Tested server-side report dataset.

### Phase 3 — Add API and access controls

- Add summary, daily, asset, site and exception endpoints.
- Apply the user's Fuel Reports permissions and strict site/tank scope.
- Add server pagination and sorting.
- Ensure exports cannot bypass site restrictions.

**Deliverable:** Secure report APIs.

### Phase 4 — Build the in-app report page

- Add Fuel → Reports menu entry.
- Add filters, KPI summaries and report tabs.
- Add asset and fuel-issue drill-through.
- Add date/site filtering and search.
- Add appropriate empty/loading/error states.

**Deliverable:** Working Fleet Register screen.

### Phase 5 — Excel and print/PDF

- Build the 11-sheet workbook.
- Build grouped, paginated print view.
- Add full-row export and report metadata.
- Validate all output totals against the API dataset.

**Deliverable:** Complete downloadable/printable reports.

### Phase 6 — Testing and rollout

- Validate against selected real fuel-issue dates and site records.
- Compare distinct asset counts with the raw fuel issue register.
- Manually verify a sample of assets that moved between sites.
- Check multiple issues per asset per day.
- Verify one asset fuelled at two sites on the same day.
- Verify voided, transfer and unmatched records.
- Check site-scoped users cannot access other sites.
- Confirm Excel/print totals reconcile with the source register.

**Deliverable:** Production-ready Fuel-Confirmed Working Fleet Register.

---

## 11. Acceptance criteria

The report is complete only when these conditions pass:

### Inclusion and completeness

- Every valid positive-litre fuel issue in the selected date range is represented in the source issue register.
- Every asset with at least one qualifying issue appears once in the unique working-fleet list.
- No asset with zero qualifying issues appears in the main working-fleet list.
- Historical assets are retained even if their current status is disposed/decommissioned.
- Unmatched records are visible in exceptions, not silently lost.

### Site and date correctness

- Historical site is resolved for the issue date, not taken from the current asset project.
- Fuel source location and operating location are separately displayed.
- SLST date grouping is consistent around midnight.
- Same asset with multiple slips on one date counts as one asset-day.
- Same asset at two sites on one day appears in both site details but counts once in company-wide unique assets/asset-days.
- Company-wide litres/cost equal source valid issue totals without duplicate aggregation.

### Operational evidence

- Fuel-confirmed status does not automatically claim productive work.
- Same-day work evidence is distinguished from meter interval evidence.
- Breakdown/idle conflicts are visible.
- Missing work evidence is labelled, not treated as zero working hours.

### Security and export

- Site/tank permissions apply to all tabs and exports.
- An invalid site filter never returns unrestricted data.
- Screen pagination never silently limits the total qualifying fleet.
- Excel and print totals equal the API dataset.
- Every report output records date range, filters, generation date and run ID.

---

## 12. Recommended final report view

When a manager opens the report for a selected month/year, the first screen should answer:

**“Which vehicles and machinery received fuel anywhere in the company during this period?”**

Then the manager can open:

- The complete unique working vehicle/machinery list.
- Each site's own working-fleet list.
- The day-wise list of every asset that received fuel.
- The fuel slip and meter evidence for an asset.
- Whether operation was independently confirmed.
- Assets with missing site or operating evidence.

The report must remain simple to read but complete enough for management and audit to trace every listed asset back to a valid fuel issue.

**Core implementation principle:** fuel issue records determine inclusion in the fuel-confirmed list; dated deployment data determines the historical operating site; tank data determines where fuel was dispensed; operational records determine whether actual work was independently verified. These four questions must never be merged into one unreliable status.
