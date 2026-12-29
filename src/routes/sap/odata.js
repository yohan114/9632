'use strict';

const express = require('express');
const router = express.Router();
const { coreDb, workshopDb } = require('../../db/runtime');
const { asyncHandler } = require('../../lib/http');
const { requireSapAuth } = require('./auth');
const scope = require('../../lib/scope');
const ValuationService = require('../../services/inventory/ValuationService');

function parseODataParams(query, defaultTop = 50, maxTop = 500) {
  let top = parseInt(query['$top'] || query.top, 10);
  if (isNaN(top) || top <= 0) top = defaultTop;
  if (top > maxTop) top = maxTop;

  let skip = parseInt(query['$skip'] || query.skip, 10);
  if (isNaN(skip) || skip < 0) skip = 0;

  const count = query['$count'] === 'true' || query.count === 'true';
  const select = query['$select'] || query.select;
  const filter = query['$filter'] || query.filter;
  const orderby = query['$orderby'] || query.orderby;

  return { top, skip, count, select, filter, orderby };
}

function safeODataBase(req) {
  const safeHost = String(req.get('host') || 'localhost').replace(/[^a-zA-Z0-9.:[\]-]/g, '');
  return `${req.protocol}://${safeHost}${req.baseUrl}`;
}

router.get('/', requireSapAuth(), (req, res) => {
  const baseUrl = safeODataBase(req);
  res.json({
    '@odata.context': `${baseUrl}/$metadata`,
    value: [
      { name: 'Equipments', kind: 'EntitySet', url: 'Equipments' },
      { name: 'MaintenanceOrders', kind: 'EntitySet', url: 'MaintenanceOrders' },
      { name: 'MaterialMaster', kind: 'EntitySet', url: 'MaterialMaster' },
      { name: 'GoodsMovements', kind: 'EntitySet', url: 'GoodsMovements' },
    ],
  });
});

router.get('/\\$metadata', requireSapAuth(), (_req, res) => {
  res.set('Content-Type', 'application/xml; charset=utf-8');
  const xml = `<?xml version="1.0" encoding="utf-8"?>
<edmx:Edmx Version="4.0" xmlns:edmx="http://docs.oasis-open.org/odata/ns/edmx">
  <edmx:DataServices>
    <Schema Namespace="WorkshopOne.Enterprise" xmlns="http://docs.oasis-open.org/odata/ns/edm">
      <EntityType Name="Equipment">
        <Key>
          <PropertyRef Name="EquipmentId" />
        </Key>
        <Property Name="EquipmentId" Type="Edm.Int32" Nullable="false" />
        <Property Name="EquipmentNumber" Type="Edm.String" Nullable="false" />
        <Property Name="LicensePlate" Type="Edm.String" />
        <Property Name="Description" Type="Edm.String" />
        <Property Name="Brand" Type="Edm.String" />
        <Property Name="Category" Type="Edm.String" />
        <Property Name="OperatingStatus" Type="Edm.String" />
        <Property Name="CurrentWorkshop" Type="Edm.String" />
      </EntityType>
      
      <EntityType Name="MaintenanceOrder">
        <Key>
          <PropertyRef Name="OrderId" />
        </Key>
        <Property Name="OrderId" Type="Edm.Int32" Nullable="false" />
        <Property Name="OrderNumber" Type="Edm.String" Nullable="false" />
        <Property Name="EquipmentId" Type="Edm.Int32" />
        <Property Name="OrderType" Type="Edm.String" />
        <Property Name="Priority" Type="Edm.String" />
        <Property Name="WorkDescription" Type="Edm.String" />
        <Property Name="OrderDate" Type="Edm.Date" />
        <Property Name="Status" Type="Edm.String" />
      </EntityType>

      <EntityType Name="MaterialMaster">
        <Key>
          <PropertyRef Name="MaterialId" />
        </Key>
        <Property Name="MaterialId" Type="Edm.Int32" Nullable="false" />
        <Property Name="MaterialNumber" Type="Edm.String" Nullable="false" />
        <Property Name="Description" Type="Edm.String" />
        <Property Name="Category" Type="Edm.String" />
        <Property Name="StockUoM" Type="Edm.String" />
        <Property Name="CurrentStock" Type="Edm.Decimal" Scale="2" />
        <Property Name="BinLocation" Type="Edm.String" />
        <Property Name="MovingAverageCost" Type="Edm.Decimal" Scale="4" />
        <Property Name="StockValue" Type="Edm.Decimal" Scale="2" />
        <Property Name="NegativeExposureValue" Type="Edm.Decimal" Scale="2" />
        <Property Name="Section" Type="Edm.String" />
        <Property Name="ItemType" Type="Edm.String" />
      </EntityType>

      <EntityType Name="GoodsMovement">
        <Key>
          <PropertyRef Name="MovementId" />
        </Key>
        <Property Name="MovementId" Type="Edm.Int32" Nullable="false" />
        <Property Name="DocumentNumber" Type="Edm.String" Nullable="false" />
        <Property Name="MovementType" Type="Edm.String" Nullable="false" />
        <Property Name="PostingDate" Type="Edm.Date" />
        <Property Name="MaterialNumber" Type="Edm.String" />
        <Property Name="Quantity" Type="Edm.Decimal" Scale="2" />
      </EntityType>

      <EntityContainer Name="WorkshopOneContainer">
        <EntitySet Name="Equipments" EntityType="WorkshopOne.Enterprise.Equipment" />
        <EntitySet Name="MaintenanceOrders" EntityType="WorkshopOne.Enterprise.MaintenanceOrder" />
        <EntitySet Name="MaterialMaster" EntityType="WorkshopOne.Enterprise.MaterialMaster" />
        <EntitySet Name="GoodsMovements" EntityType="WorkshopOne.Enterprise.GoodsMovement" />
      </EntityContainer>
    </Schema>
  </edmx:DataServices>
</edmx:Edmx>`;
  res.send(xml);
});

router.get('/Equipments', requireSapAuth('EAM_Tech'), asyncHandler(async (req, res) => {
  const { top, skip, count } = parseODataParams(req.query);
  const core = coreDb();
  let total;
  if (count) {
    const c = await core.get('SELECT COUNT(*)::int AS cnt FROM core.assets');
    total = Number(c && c.cnt) || 0;
  }
  const rows = await core.all(`
    SELECT a.id::int AS "EquipmentId",
           a.code AS "EquipmentNumber",
           COALESCE(a.registration, a.code) AS "LicensePlate",
           TRIM(COALESCE(a.brand, '') || ' ' || COALESCE(a.type, '')) AS "Description",
           a.brand AS "Brand",
           a.type AS "Category",
           COALESCE(a.status, 'active') AS "OperatingStatus",
           COALESCE(p.name, 'Central Workshop') AS "CurrentWorkshop"
      FROM core.assets a
      LEFT JOIN core.projects p ON p.id = a.current_project_id
     ORDER BY a.id ASC
     LIMIT ? OFFSET ?
  `, [top, skip]);

  const baseUrl = safeODataBase(req);
  const response = {
    '@odata.context': `${baseUrl}/$metadata#Equipments`,
    value: rows,
  };
  if (count) response['@odata.count'] = total;
  res.json(response);
}));

router.get('/MaintenanceOrders', requireSapAuth('EAM_Tech'), asyncHandler(async (req, res) => {
  const { top, skip, count } = parseODataParams(req.query);
  const isUserSession = !!(req.user && (!req.sapClient || req.sapClient.id !== 'sap-integration-gateway'));
  const ws = await workshopDb(req.user || null);
  const s = ws.schema;
  const wsFilter = isUserSession ? scope.wsSql('j.workshop_id', await scope.reachAsync(req.user)) : '';
  const fabFilter = isUserSession ? scope.fabricationFilter(req.user, 'j') : '';
  const whereSql = `WHERE 1=1${wsFilter}${fabFilter}`;
  let total;
  if (count) {
    const c = await ws.get(`SELECT COUNT(*)::int AS cnt FROM ${s}.job_cards j ${whereSql}`);
    total = Number(c && c.cnt) || 0;
  }
  const rows = await ws.all(`
    SELECT j.id::int AS "OrderId",
           j.job_no AS "OrderNumber",
           j.asset_id::int AS "EquipmentId",
           j.type AS "OrderType",
           COALESCE(j.severity, 'normal') AS "Priority",
           j.description AS "WorkDescription",
           TO_CHAR(COALESCE(j.requested_at, CURRENT_TIMESTAMP), 'YYYY-MM-DD') AS "OrderDate",
           j.status AS "Status",
           COALESCE(w.name, 'Central Workshop') AS "Workshop"
      FROM ${s}.job_cards j
      LEFT JOIN core.workshops w ON w.id = j.workshop_id
      ${whereSql}
     ORDER BY j.id DESC
     LIMIT ? OFFSET ?
  `, [top, skip]);

  const baseUrl = safeODataBase(req);
  const response = {
    '@odata.context': `${baseUrl}/$metadata#MaintenanceOrders`,
    value: rows,
  };
  if (count) response['@odata.count'] = total;
  res.json(response);
}));

router.get('/MaterialMaster', requireSapAuth('MM_Clerk'), asyncHandler(async (req, res) => {
  const { top, skip, count } = parseODataParams(req.query);
  if (ValuationService.isCanonicalValuationEnabled()) {
    let storeIds = null;
    const rawStore = req.query.store_id ?? req.query.store_location_id;
    if (rawStore != null && String(rawStore).trim() !== '' && String(rawStore).trim().toLowerCase() !== 'all') {
      const sid = Number(rawStore);
      if (!Number.isSafeInteger(sid) || sid <= 0) {
        return res.status(400).json({ error: 'Invalid store_id' });
      }
      storeIds = [sid];
    }
    const out = await ValuationService.getODataMaterialMaster(coreDb(), { top, skip, count, storeIds });
    const baseUrl = safeODataBase(req);
    const response = {
      '@odata.context': `${baseUrl}/$metadata#MaterialMaster`,
      '@WorkshopOne.valuation': out.valuation,
      value: out.value,
    };
    if (count) response['@odata.count'] = out.total;
    return res.json(response);
  }
  const ws = await workshopDb(req.user || null);
  const s = ws.schema;
  let total;
  if (count) {
    const c = await ws.get(`SELECT COUNT(*)::int AS cnt FROM ${s}.store_items`);
    total = Number(c && c.cnt) || 0;
  }
  const rows = await ws.all(`
    SELECT i.id::int AS "MaterialId",
           COALESCE(i.part_number, i.item_no, 'MAT-' || CAST(i.id AS TEXT)) AS "MaterialNumber",
           COALESCE(i.name, i.description, '') AS "Description",
           i.category AS "Category",
           COALESCE(i.unit, 'EA') AS "StockUoM",
           COALESCE(i.balance, 0)::double precision AS "CurrentStock",
           COALESCE(i.rack, 'CENTRAL') AS "BinLocation"
      FROM ${s}.store_items i
     ORDER BY i.id ASC
     LIMIT ? OFFSET ?
  `, [top, skip]);

  const baseUrl = safeODataBase(req);
  const response = {
    '@odata.context': `${baseUrl}/$metadata#MaterialMaster`,
    value: rows,
  };
  if (count) response['@odata.count'] = total;
  res.json(response);
}));

router.get('/GoodsMovements', requireSapAuth('MM_Clerk'), asyncHandler(async (req, res) => {
  const { top, skip, count } = parseODataParams(req.query);
  const ws = await workshopDb(req.user || null);
  const s = ws.schema;
  let total;
  if (count) {
    const c = await ws.get(`SELECT COUNT(*)::int AS cnt FROM ${s}.issues`);
    total = Number(c && c.cnt) || 0;
  }
  const rows = await ws.all(`
    SELECT iss.id::int AS "MovementId",
           COALESCE(iss.min_no, 'ISS-' || CAST(iss.id AS TEXT)) AS "DocumentNumber",
           '201-GI-Workshop' AS "MovementType",
           TO_CHAR(COALESCE(iss.issue_date, CURRENT_DATE), 'YYYY-MM-DD') AS "PostingDate",
           COALESCE(item.part_number, item.item_no, 'MAT-' || CAST(iss.store_item_id AS TEXT)) AS "MaterialNumber",
           COALESCE(iss.qty, 0)::double precision AS "Quantity"
      FROM ${s}.issues iss
      LEFT JOIN ${s}.store_items item ON item.id = iss.store_item_id
     ORDER BY iss.id DESC
     LIMIT ? OFFSET ?
  `, [top, skip]);

  const baseUrl = safeODataBase(req);
  const response = {
    '@odata.context': `${baseUrl}/$metadata#GoodsMovements`,
    value: rows,
  };
  if (count) response['@odata.count'] = total;
  res.json(response);
}));

module.exports = router;
