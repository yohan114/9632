'use strict';

const { round2, round4 } = require('./running_charts_parser');

const MAX_DAILY_BY_UNIT = {
  HOURS: 24,
  KM: 1500,
};

function normTypeName(name) {
  return String(name || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, ' ')
    .trim();
}

function buildRateLookup(standardRates = []) {
  const byKey = new Map();
  for (const r of standardRates) {
    if (r.active === 0) continue;
    const key = normTypeName(r.type_name || r.type_norm);
    if (!key) continue;
    byKey.set(`${r.fleet_kind}:${key}`, r);
    if (!byKey.has(key)) byKey.set(key, r);
  }
  return byKey;
}

function findStandardRate(rateLookup, fleetKind, sheetVehicleType) {
  const key = normTypeName(sheetVehicleType);
  if (!key) return null;
  if (rateLookup.has(`${fleetKind}:${key}`)) return rateLookup.get(`${fleetKind}:${key}`);
  if (rateLookup.has(key)) return rateLookup.get(key);

  const stripped = key.replace(/\s+/g, '');
  for (const [k, v] of rateLookup.entries()) {
    const target = k.includes(':') ? k.split(':')[1] : k;
    if (fleetKind && k.includes(':') && !k.startsWith(`${fleetKind}:`)) continue;
    if (target.replace(/\s+/g, '') === stripped) return v;
  }
  return null;
}

/**
 * Evaluate a single vehicle/machine monthly consumption rate against Standard Fuel Consumption Rates.
 */
function evaluateStandardConsumption({ fleetKind, sheetVehicleType, totalFuelLitres, workedUnits, coherentWorkedUnits, workingDays, rateLookup }) {
  const stdRate = findStandardRate(rateLookup, fleetKind, sheetVehicleType);
  const fuel = round2(totalFuelLitres) || 0;
  const rawUnits = round2(workedUnits) || 0;
  const cohUnits = coherentWorkedUnits != null ? round2(coherentWorkedUnits) : rawUnits;

  let actualRateRaw = null;
  let actualRateCoherent = null;
  if (fleetKind === 'VEHICLE') {
    actualRateRaw = fuel > 0 && rawUnits > 0 ? round4(rawUnits / fuel) : null;
    actualRateCoherent = fuel > 0 && cohUnits > 0 ? round4(cohUnits / fuel) : null;
  } else if (stdRate && stdRate.rule_operator === 'MAX_L_PER_DAY') {
    const days = workingDays || 0;
    actualRateRaw = days > 0 ? round4(fuel / days) : null;
    actualRateCoherent = actualRateRaw;
  } else {
    actualRateRaw = rawUnits > 0 ? round4(fuel / rawUnits) : null;
    actualRateCoherent = cohUnits > 0 ? round4(fuel / cohUnits) : null;
  }

  if (fuel > 0 && rawUnits === 0 && cohUnits === 0 && (!stdRate || stdRate.rule_operator !== 'MAX_L_PER_DAY')) {
    return {
      standard_rate_id: stdRate ? stdRate.id || null : null,
      standard_type: stdRate ? stdRate.type_name : sheetVehicleType || null,
      rule_operator: stdRate ? stdRate.rule_operator : null,
      threshold_value: stdRate ? stdRate.threshold_value : null,
      unit: stdRate ? stdRate.unit : (fleetKind === 'VEHICLE' ? 'KM/L' : 'L/Hr'),
      actual_rate_raw: null,
      actual_rate_coherent: null,
      status: 'NO_METER',
    };
  }

  if (!stdRate || stdRate.threshold_value === null || stdRate.threshold_value === undefined) {
    return {
      standard_rate_id: stdRate ? stdRate.id || null : null,
      standard_type: stdRate ? stdRate.type_name : sheetVehicleType || null,
      rule_operator: stdRate ? stdRate.rule_operator : null,
      threshold_value: null,
      unit: stdRate ? stdRate.unit : (fleetKind === 'VEHICLE' ? 'KM/L' : 'L/Hr'),
      actual_rate_raw: actualRateRaw,
      actual_rate_coherent: actualRateCoherent,
      status: 'NO_STANDARD',
    };
  }

  const evalMetric = actualRateCoherent !== null ? actualRateCoherent : actualRateRaw;
  let status = 'NO_METER';
  if (evalMetric !== null) {
    if (stdRate.rule_operator === 'MIN_KM_PER_L') {
      status = evalMetric >= stdRate.threshold_value ? 'PASS' : 'UNDER_EFFICIENCY';
    } else {
      status = evalMetric <= stdRate.threshold_value ? 'PASS' : 'OVER_CONSUMPTION';
    }
  } else if (fuel === 0 && rawUnits === 0) {
    status = 'IDLE';
  }

  return {
    standard_rate_id: stdRate.id || null,
    standard_type: stdRate.type_name,
    rule_operator: stdRate.rule_operator,
    threshold_value: stdRate.threshold_value,
    unit: stdRate.unit,
    actual_rate_raw: actualRateRaw,
    actual_rate_coherent: actualRateCoherent,
    status,
  };
}

/**
 * Validate parsed daily blocks and monthly summary totals, flagging meter/time/chart/standby/lube
 * anomalies without altering any raw values.
 */
function validateParsedWorkbook(parsed, standardRates = []) {
  const rateSource = standardRates.length > 0 ? standardRates : parsed.standard_rates || [];
  const rateLookup = buildRateLookup(rateSource);
  const anomalies = [];
  const summaryByCanon = new Map((parsed.monthly_summaries || []).map((s) => [s.canon_label, s]));
  const serviceHints = [];

  for (const block of parsed.blocks || []) {
    const entries = [...(block.entries || [])].sort((a, b) => {
      if (a.entry_date !== b.entry_date) return a.entry_date.localeCompare(b.entry_date);
      return (a.ref_no || 0) - (b.ref_no || 0);
    });

    const unitType = block.unit_type || 'HOURS';
    const maxPerDay = MAX_DAILY_BY_UNIT[unitType] || 24;
    const fleetKind = unitType === 'KM' ? 'VEHICLE' : 'MACHINE';

    let prevEndMeter = null;
    let prevChartNoNum = null;
    const seenChartDates = new Map();

    let rawWorkedSum = 0;
    let coherentWorkedSum = 0;
    let rawClockSum = 0;
    let normalizedClockSum = 0;
    let fuelSum = 0;
    let oil15w40Sum = 0;
    let oilDs40Sum = 0;
    let oilHydraulicSum = 0;
    let oilGearSum = 0;
    let adblueSum = 0;
    let oilDiffSum = 0;
    let greaseSum = 0;
    let runningDayCount = 0;
    let standbyDayCount = 0;
    let openingStartMeter = null;
    let closingEndMeter = null;

    for (const row of entries) {
      if (openingStartMeter === null && row.start_meter !== null && row.start_meter !== undefined) {
        openingStartMeter = row.start_meter;
      }
      if (row.end_meter !== null && row.end_meter !== undefined) {
        closingEndMeter = row.end_meter;
      }
      const flags = [];
      const addFlag = (code, severity, message, extra = {}) => {
        flags.push({ code, severity, message, ...extra });
        anomalies.push({
          asset_label: block.raw_vehicle_label,
          asset_id: block.resolved_asset ? block.resolved_asset.asset_id : null,
          entry_date: row.entry_date,
          ref_no: row.ref_no,
          r_chart_no: row.r_chart_no,
          code,
          severity,
          message,
          ...extra,
        });
      };

      if (block.is_stray_template) {
        addFlag(
          'STRAY_TEMPLATE_ENTRY',
          'warning',
          `Template placeholder "${block.raw_vehicle_label}" contains activity (${row.clock_hours || row.worked_units || 0}) on ${row.entry_date}.`
        );
      }

      let rowCoherentExcluded = false;
      let rowOverlapDeduct = 0;

      if (row.worked_units !== null && row.worked_units < 0) {
        addFlag(
          'NEGATIVE_WORKED',
          'error',
          `Negative worked ${unitType === 'KM' ? 'distance' : 'hours'} (${row.worked_units}) from ${row.start_meter} -> ${row.end_meter}.`,
          { raw_value: row.worked_units }
        );
        rowCoherentExcluded = true;
      }

      if (unitType === 'HOURS' && row.worked_units !== null && row.worked_units > maxPerDay) {
        addFlag(
          'IMPOSSIBLE_DAILY_HOURS',
          'error',
          `Daily machine worked hours (${row.worked_units}) exceed ${maxPerDay}h physical limit (${row.start_meter} -> ${row.end_meter}).`,
          { raw_value: row.worked_units }
        );
        rowCoherentExcluded = true;
      }

      if (unitType === 'KM' && row.worked_units !== null && row.worked_units > maxPerDay) {
        addFlag(
          'IMPOSSIBLE_DAILY_KM',
          'error',
          `Daily vehicle distance (${row.worked_units} km) exceeds ${maxPerDay} km/day sanity limit (${row.start_meter} -> ${row.end_meter}).`,
          { raw_value: row.worked_units }
        );
        rowCoherentExcluded = true;
      }

      if ((row.clock_hours !== null && row.clock_hours < 0) || (row.normalized_clock_hours !== null && row.normalized_clock_hours < 0)) {
        addFlag(
          'NEGATIVE_CLOCK_HOURS',
          'error',
          `Negative site clock hours (${row.clock_hours}) from ${row.start_time_raw} -> ${row.end_time_raw}.`,
          { raw_value: row.clock_hours }
        );
      }

      if (row.clock_hours !== null && row.clock_hours > 24) {
        addFlag(
          'IMPOSSIBLE_DAILY_HOURS',
          'error',
          `Site Time Run (${row.clock_hours}h from ${row.start_time_raw} -> ${row.end_time_raw}) exceeds 24h in one day.`,
          { raw_value: row.clock_hours }
        );
      }

      if (prevEndMeter !== null && row.start_meter !== null) {
        const diff = round2(row.start_meter - prevEndMeter);
        if (diff < -0.05) {
          const overlapAmt = round2(Math.abs(diff));
          const sev = overlapAmt >= 1 ? 'error' : 'warning';
          addFlag(
            'METER_OVERLAP',
            sev,
            `Start meter (${row.start_meter}) is ${overlapAmt} below prior day's end meter (${prevEndMeter}).`,
            { prev_end_meter: prevEndMeter, overlap: overlapAmt }
          );
          if (row.end_meter !== null && row.end_meter >= prevEndMeter) {
            rowOverlapDeduct = overlapAmt;
          }
        } else if (diff > (unitType === 'KM' ? 5 : 2)) {
          addFlag(
            'METER_GAP',
            'warning',
            `Start meter (${row.start_meter}) jumps +${diff} above prior day's end meter (${prevEndMeter}).`,
            { prev_end_meter: prevEndMeter, gap: diff }
          );
        }
      }

      if (row.fuel_issue_meter !== null) {
        if (row.start_meter !== null && row.end_meter !== null && row.start_meter <= row.end_meter) {
          const tol = unitType === 'KM' ? 25 : 5;
          if (row.fuel_issue_meter < row.start_meter - tol || row.fuel_issue_meter > row.end_meter + tol) {
            addFlag(
              'FUEL_METER_OUT_OF_RANGE',
              'warning',
              `Fuel Issue Meter (${row.fuel_issue_meter}) lies outside [${row.start_meter}, ${row.end_meter}].`,
              { fuel_issue_meter: row.fuel_issue_meter }
            );
          }
        } else if (prevEndMeter !== null && Math.abs(row.fuel_issue_meter - prevEndMeter) > (unitType === 'KM' ? 500 : 50)) {
          addFlag(
            'FUEL_METER_OUT_OF_RANGE',
            'warning',
            `Fuel Issue Meter (${row.fuel_issue_meter}) diverges from prior meter (${prevEndMeter}) with no daily start/end meter.`,
            { fuel_issue_meter: row.fuel_issue_meter }
          );
        }
      }

      if (
        row.fuel_litres > 0 &&
        ((row.start_meter === null && row.end_meter === null) || (row.start_meter === 0 && row.end_meter === 0))
      ) {
        addFlag(
          'NO_METER_WITH_FUEL',
          'warning',
          `${row.fuel_litres} L fuel issued without active Start/End Meter readings.`
        );
      }

      if (row.r_chart_no) {
        const key = String(row.r_chart_no).trim();
        if (seenChartDates.has(key)) {
          addFlag(
            'DUPLICATE_R_CHART_NO',
            'warning',
            `R chart no "${key}" repeats (previously seen on ${seenChartDates.get(key)}).`
          );
        } else {
          seenChartDates.set(key, row.entry_date);
        }

        if (/^\d+$/.test(key)) {
          const num = Number(key);
          if (prevChartNoNum !== null && num !== prevChartNoNum) {
            const step = num - prevChartNoNum;
            if (step > 10 || step < -1) {
              addFlag(
                'R_CHART_SEQUENCE_GAP',
                'warning',
                `R chart no "${num}" jumps from previous "${prevChartNoNum}" (diff ${step}).`
              );
            }
          }
          prevChartNoNum = num;
        }
      }

      const lubeTotal = round2(
        row.oil_15w40_l + row.oil_ds40_l + row.oil_hydraulic_l +
        row.oil_gear_l + row.adblue_l + row.oil_diff_l + row.grease_kg
      ) || 0;

      if (row.run_status === 'STANDBY') {
        standbyDayCount++;
        if ((row.worked_units && row.worked_units !== 0) || row.fuel_litres > 0) {
          addFlag(
            'STANDBY_WITH_WORK',
            'warning',
            `Row marked STANDBY yet shows worked=${row.worked_units || 0}, fuel=${row.fuel_litres}L.`
          );
        }
      } else if (row.run_status === 'RUNNING') {
        runningDayCount++;
      }

      if (lubeTotal > 0 && row.run_status !== 'RUNNING' && (!row.worked_units || row.worked_units === 0) && row.fuel_litres === 0) {
        addFlag(
          'LUBE_ON_NON_RUNNING_DAY',
          'warning',
          `Lubricant/grease (${lubeTotal}) issued on non-running day.`
        );
      }

      if (row.service_meter_hint !== null) {
        serviceHints.push({
          asset_label: block.raw_vehicle_label,
          asset_id: block.resolved_asset ? block.resolved_asset.asset_id : null,
          entry_date: row.entry_date,
          r_chart_no: row.r_chart_no,
          service_meter_hint: row.service_meter_hint,
          remarks: row.remarks,
        });
      }

      row.flags = flags;

      if (row.worked_units !== null) {
        rawWorkedSum += row.worked_units;
        if (!rowCoherentExcluded && !block.is_stray_template) {
          coherentWorkedSum += Math.max(0, round2(row.worked_units - rowOverlapDeduct) || 0);
        }
      }
      if (row.clock_hours !== null) rawClockSum += row.clock_hours;
      if (row.normalized_clock_hours !== null) normalizedClockSum += row.normalized_clock_hours;
      fuelSum += row.fuel_litres || 0;
      oil15w40Sum += row.oil_15w40_l || 0;
      oilDs40Sum += row.oil_ds40_l || 0;
      oilHydraulicSum += row.oil_hydraulic_l || 0;
      oilGearSum += row.oil_gear_l || 0;
      adblueSum += row.adblue_l || 0;
      oilDiffSum += row.oil_diff_l || 0;
      greaseSum += row.grease_kg || 0;

      if (row.end_meter !== null && !rowCoherentExcluded) {
        prevEndMeter = row.end_meter;
      }
    }

    const computedWorked = round2(rawWorkedSum) || 0;
    const coherentWorked = round2(coherentWorkedSum) || 0;
    const computedClock = round2(rawClockSum) || 0;
    const computedNormClock = round2(normalizedClockSum) || 0;
    const computedFuel = round2(fuelSum) || 0;

    let s = summaryByCanon.get(block.canon_label);
    if (!s) {
      s = {
        raw_vehicle_label: block.raw_vehicle_label,
        canon_label: block.canon_label,
        sheet_vehicle_type: block.sheet_vehicle_type,
        sheet_kind: block.sheet_kind || parsed.sheet_kind,
        working_days: runningDayCount,
        sheet_worked_units: block.sheet_totals ? block.sheet_totals.worked_units : computedWorked,
        sheet_clock_hours: block.sheet_totals ? block.sheet_totals.clock_hours : computedClock,
        sheet_fuel_litres: block.sheet_totals ? block.sheet_totals.fuel_litres : computedFuel,
        sheet_consumption: null,
        oil_15w40_l: round2(oil15w40Sum) || 0,
        oil_ds40_l: round2(oilDs40Sum) || 0,
        oil_hydraulic_l: round2(oilHydraulicSum) || 0,
        oil_gear_l: round2(oilGearSum) || 0,
        adblue_l: round2(adblueSum) || 0,
        oil_diff_l: round2(oilDiffSum) || 0,
        grease_kg: round2(greaseSum) || 0,
      };
      summaryByCanon.set(block.canon_label, s);
    }

    const varianceNotes = [];
    const sheetWorked = round2(s.sheet_worked_units);
    const sheetClock = round2(s.sheet_clock_hours);
    const sheetFuel = round2(s.sheet_fuel_litres);

    if (sheetWorked !== null && Math.abs(sheetWorked - computedWorked) > 0.2) {
      varianceNotes.push(`Summary worked (${sheetWorked}) vs daily sum (${computedWorked})`);
    }
    if (sheetClock !== null && Math.abs(sheetClock - computedClock) > 0.2) {
      varianceNotes.push(`Summary clock hrs (${sheetClock}) vs daily sum (${computedClock})`);
    }
    if (sheetFuel !== null && Math.abs(sheetFuel - computedFuel) > 0.2) {
      varianceNotes.push(`Summary fuel (${sheetFuel}L) vs daily sum (${computedFuel}L)`);
    }
    if (standbyDayCount > 0 && s.working_days != null && s.working_days > runningDayCount) {
      varianceNotes.push(`Summary Working Days (${s.working_days}) includes ${standbyDayCount} STANDBY day(s) (active=${runningDayCount})`);
    }
    if (computedNormClock !== computedClock && Math.abs(computedNormClock - computedClock) > 0.05) {
      varianceNotes.push(`Base-60 HH.MM site clock (${computedNormClock}h) vs sheet base-10 subtraction (${computedClock}h)`);
    }

    const rateEval = evaluateStandardConsumption({
      fleetKind,
      sheetVehicleType: s.sheet_vehicle_type || block.sheet_vehicle_type,
      totalFuelLitres: computedFuel,
      workedUnits: computedWorked,
      coherentWorkedUnits: coherentWorked,
      workingDays: s.working_days || runningDayCount,
      rateLookup,
    });

    s.unit_type = unitType;
    s.opening_start_meter = openingStartMeter;
    s.closing_end_meter = closingEndMeter;
    s.computed_worked_units = computedWorked;
    s.coherent_worked_units = coherentWorked;
    s.computed_clock_hours = computedClock;
    s.normalized_clock_hours = computedNormClock;
    s.computed_fuel_litres = computedFuel;
    s.running_days = runningDayCount;
    s.standby_days = standbyDayCount;
    s.variance_notes = varianceNotes;
    s.standard_rate_eval = rateEval;
    s.standard_rate_status = rateEval.status;
  }

  return {
    anomalies,
    service_hints: serviceHints,
    monthly_summaries: Array.from(summaryByCanon.values()),
    anomaly_counts: {
      total: anomalies.length,
      error: anomalies.filter((a) => a.severity === 'error').length,
      warning: anomalies.filter((a) => a.severity === 'warning').length,
    },
  };
}

module.exports = {
  normTypeName,
  buildRateLookup,
  findStandardRate,
  evaluateStandardConsumption,
  validateParsedWorkbook,
};
