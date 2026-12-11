const trainingMonths = 3;
const windowMonths = 12;
const maxBacktests = 3;

function monthShift(month, offset) {
  const date = new Date(month + "T00:00:00Z");
  date.setUTCMonth(date.getUTCMonth() + offset);
  return date.toISOString().slice(0,10);
}

function trainingFor(rows, monthsBefore, inclusive) {
  const start = monthShift(monthsBefore,1-windowMonths-(inclusive?0:1));
  return rows.filter(row => row.eligible && row.month>=start &&
    (inclusive ? row.month<=monthsBefore : row.month<monthsBefore)).slice(-trainingMonths);
}

function fit(rows) {
  if (rows.length<trainingMonths) return null;
  const totals = rows.reduce((sum,row) => ({
    liters:sum.liters+row.liters,cost:sum.cost+row.cost,activity:sum.activity+row.activity
  }),{liters:0,cost:0,activity:0});
  return { months:rows.map(row=>row.month), liters:totals.liters, activity:totals.activity,
    liters_per_activity:totals.liters/totals.activity, tariff:totals.liters>0 ? totals.cost/totals.liters : null };
}

function eligibility(row, input, vehicle) {
  if (row.liters<0 || row.cost<0) return {eligible:false,reason:"negative_actual"};
  if (!vehicle) {
    const activity = input?.observed_days;
    return activity>0 ? {eligible:true,activity} : {eligible:false,reason:"missing_days"};
  }
  if (!row.has_vehicle_snapshot || !row.has_odometer_snapshot) return {eligible:false,reason:"missing_snapshot"};
  if (row.unmapped_liters>0 || !(row.km>0) || !(row.liters>0) || Math.abs(row.paired_liters-row.liters)>1e-7) {
    return {eligible:false,reason:"incomplete_km"};
  }
  return {eligible:true,activity:row.km};
}

function score(tests, field) {
  if (!tests.length) return null;
  const totalActual = tests.reduce((sum,row)=>sum+Math.abs(row["actual_"+field]),0);
  const errors = tests.map(row=>row["forecast_"+field]-row["actual_"+field]);
  const sumAbs = errors.reduce((sum,value)=>sum+Math.abs(value),0);
  const sumBias = errors.reduce((sum,value)=>sum+value,0);
  return { mae:sumAbs/tests.length,bias:sumBias/tests.length,
    wape:totalActual>0 ? sumAbs/totalActual : null,bias_pct:totalActual>0 ? sumBias/totalActual : null };
}

export function buildRkapForecast(data) {
  const inputs = new Map(data.inputs.map(input=>[input.month,input]));
  const budget = new Map(data.budget.map(row=>[row.month,row]));
  const history = data.history.filter(row=>row.month<=data.cutoff).sort((a,b)=>a.month.localeCompare(b.month))
    .map(row=>({...row,...eligibility(row,inputs.get(row.month),Boolean(data.vehicle)),input:inputs.get(row.month)??null}));
  const closed = new Map(history.map(row=>[row.month,row]));
  const calibration = fit(trainingFor(history,data.cutoff,true));
  const tests = history.filter(row=>row.eligible && row.month>=monthShift(data.cutoff,1-windowMonths)).flatMap(row => {
    const prior = fit(trainingFor(history,row.month,false));
    if (!prior) return [];
    const forecast_liters = prior.liters_per_activity*row.activity;
    if (forecast_liters!==0 && !(prior.tariff>0)) return [];
    return [{month:row.month,activity:row.activity,training:prior.months,actual_liters:row.liters,
      actual_cost:row.cost,forecast_liters,forecast_cost:forecast_liters*(prior.tariff??0)}];
  }).slice(-maxBacktests);
  const validated = calibration!=null && tests.length>0;
  const months = Array.from({length:12},(_,index) => {
    const month = data.year+"-"+String(index+1).padStart(2,"0")+"-01";
    const input = inputs.get(month)??null;
    const plan = budget.get(index+1)??null;
    const entry = {month,input,plan_liters:plan?.liters??null,plan_cost:plan?.cost??null};
    if (month<=data.cutoff) {
      const actual = closed.get(month);
      if (!actual || data.vehicle && (!actual.has_vehicle_snapshot || actual.unmapped_liters>0)) {
        return {...entry,status:"missing_actual",liters:null,cost:null};
      }
      return {...entry,status:"actual",liters:actual.liters,cost:actual.cost,close_revision:actual.revision};
    }
    const activity = input?.planned_activity??null;
    const tariff = input?.tariff??calibration?.tariff??null;
    const tariff_source = input?.tariff!=null ? "assumption" : tariff!=null ? "history" : null;
    const result = {...entry,activity,tariff,tariff_source,liters:null,cost:null};
    if (activity===0) return {...result,status:"zero_plan",liters:0,cost:0};
    if (!validated) return {...result,status:"insufficient_history"};
    if (activity==null) return {...result,status:"missing_activity"};
    const liters = activity*calibration.liters_per_activity;
    if (tariff==null && liters>0) return {...result,status:"missing_tariff",liters};
    return {...result,status:"estimate",liters,cost:liters*(tariff??0)};
  });
  const totals = (rows,field) => rows.length>0 && rows.every(row=>row[field]!=null)
    ? rows.reduce((sum,row)=>sum+row[field],0) : null;
  const actual = months.filter(row=>row.status==="actual");
  const actualCount = months.filter(row=>row.month<=data.cutoff).length;
  return {
    year:data.year,cutoff:data.cutoff,lane:data.lane,unit:data.unit,fuel:data.fuel,vehicle:data.vehicle,
    role:data.role,version:data.version,method:data.vehicle?"verified_km":"operating_days",
    history,months,calibration,validated,
    backtest:{rows:tests,liters:score(tests,"liters"),cost:score(tests,"cost")},
    annual:{liters:totals(months,"liters"),cost:totals(months,"cost"),
      plan_liters:totals(months,"plan_liters"),plan_cost:totals(months,"plan_cost"),
      actual_liters:totals(actual,"liters"),actual_cost:totals(actual,"cost"),
      months_actual:actual.length,months_expected:actualCount}
  };
}
