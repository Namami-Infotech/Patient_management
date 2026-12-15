// const pool = require('../config/database');

// /**
//  * Parses CheckpointId list strings like "1,2,3" or "1:2:3" into ordered integer IDs.
//  */
// function parseCheckpointIds(rawText) {
//   if (!rawText) return [];
//   const seen = new Set();
//   const ids = [];
//   for (const part of String(rawText).split(/[\s,:;|]+/)) {
//     const num = Number(part.trim());
//     if (Number.isInteger(num) && num > 0 && !seen.has(num)) {
//       seen.add(num);
//       ids.push(num);
//     }
//   }
//   return ids;
// }

// /**
//  * Loads `type` and `typeext` master lookup maps keyed by numeric TypeId.
//  */
// async function loadTypeDefinitions() {
//   const [typeRows] = await pool.query('SELECT typeId, type FROM `type` ORDER BY typeId ASC');
//   const [typeExtRows] = await pool.query('SELECT * FROM typeext ORDER BY TypeId ASC');

//   const typeMap = new Map(typeRows.map((t) => [Number(t.typeId), t]));
//   const typeExtMap = new Map(typeExtRows.map((te) => [Number(te.TypeId), te]));

//   return { typeRows, typeExtRows, typeMap, typeExtMap };
// }

// function attachTypeInfo(row, typeMap, typeExtMap) {
//   const tid = row.TypeId !== undefined && row.TypeId !== null ? Number(row.TypeId) : null;
//   const typeObj = tid ? typeMap.get(tid) || null : null;
//   const typeExtObj = tid ? typeExtMap.get(tid) || null : null;

//   return {
//     ...row,
//     TypeName: typeObj?.type || typeExtObj?.Type || null,
//     type: typeObj,
//     typeExtension: typeExtObj
//   };
// }

// /**
//  * Loads ordered active checkpoints configured in `menucheckpoints` for `menuId`,
//  * enriched with `type` and `typeext` definitions.
//  */
// async function getCheckpointsForMenu(menuId = 1, typeDefs = null) {
//   const [menuRows] = await pool.query(
//     `SELECT *
//      FROM menucheckpoints
//      WHERE MenuId = ? AND Active = 1`,
//     [Number(menuId)]
//   );

//   const orderedIds = [];
//   const seen = new Set();
//   for (const row of menuRows) {
//     for (const id of parseCheckpointIds(row.CheckpointId)) {
//       if (!seen.has(id)) {
//         seen.add(id);
//         orderedIds.push(id);
//       }
//     }
//   }

//   const { typeMap, typeExtMap } = typeDefs || (await loadTypeDefinitions());

//   let checkpoints = [];
//   if (orderedIds.length) {
//     const [chkRows] = await pool.query(
//       `SELECT *
//        FROM checkpoints
//        WHERE CheckpointId IN (?) AND Active = 1`,
//       [orderedIds]
//     );
//     const byId = new Map(chkRows.map((c) => [Number(c.CheckpointId), attachTypeInfo(c, typeMap, typeExtMap)]));
//     checkpoints = orderedIds.map((id) => byId.get(id)).filter(Boolean);
//   } else if (menuRows.length === 0 && Number(menuId) === 1) {
//     const [chkRows] = await pool.query(
//       `SELECT *
//        FROM checkpoints
//        WHERE Active = 1
//        ORDER BY CheckpointId ASC`
//     );
//     checkpoints = chkRows.map((c) => attachTypeInfo(c, typeMap, typeExtMap));
//   }

//   return { menu: menuRows, checkpoints };
// }

// /**
//  * GET /api/checkpoints/types
//  * Returns all `type` and `typeext` definitions.
//  */
// async function getCheckpointTypes(req, res) {
//   try {
//     const { typeRows, typeExtRows } = await loadTypeDefinitions();
//     return res.json({
//       types: typeRows,
//       typeExtensions: typeExtRows
//     });
//   } catch (err) {
//     return res.status(500).json({ message: 'Failed to load checkpoint types', error: err.message });
//   }
// }

// /**
//  * GET /api/checkpoints?menuId=1  |  GET /api/checkpoints/:menuId
//  * Returns menu mapping and dynamic active checkpoints (with `type` and `typeext`) for the form.
//  */
// async function getCheckpoints(req, res) {
//   try {
//     const menuId = Number(req.params.menuId || req.query.menuId || 1);
//     if (!Number.isInteger(menuId) || menuId <= 0) {
//       return res.status(400).json({ message: 'Valid menuId is required' });
//     }

//     const typeDefs = await loadTypeDefinitions();
//     const { menu, checkpoints } = await getCheckpointsForMenu(menuId, typeDefs);
//     return res.json({
//       menuId,
//       menu,
//       checkpoints
//     });
//   } catch (err) {
//     return res.status(500).json({ message: 'Failed to load checkpoints', error: err.message });
//   }
// }

// /**
//  * POST /api/checkpoints/submit
//  * Saves dynamic form submission into `transactionhdr` and `transactiondtl`.
//  */
// async function submitTransactionForm(req, res) {
//   const conn = await pool.getConnection();
//   try {
//     const body = req.body || {};
//     const menuId = Number(body.menuId ?? body.MenuId ?? 1);
//     if (!Number.isInteger(menuId) || menuId <= 0) {
//       return res.status(400).json({ message: 'Valid menuId is required' });
//     }

//     const rawActivityId = body.activityId ?? body.ActivityId;
//     const activityId =
//       rawActivityId !== undefined && rawActivityId !== null && String(rawActivityId).trim()
//         ? String(rawActivityId).trim().slice(0, 255)
//         : `ACT-${Date.now()}-${Math.floor(1000 + Math.random() * 9000)}`;

//     const status = String(body.status ?? body.Status ?? 'Submitted').trim().slice(0, 20) || 'Submitted';
//     const verifierActivityId = body.verifierActivityId ?? body.VerifierActivityId ?? null;
//     const approverActivityId = body.approverActivityId ?? body.ApproverActivityId ?? null;

//     const defaultLatLong = body.latLong ?? body.LatLong ?? null;
//     const defaultDatetime =
//       body.datetime ?? body.Datetime ?? new Date().toISOString().slice(0, 19).replace('T', ' ');

//     const entries = [];
//     const rawDetails = Array.isArray(body.details)
//       ? body.details
//       : Array.isArray(body.Details)
//         ? body.Details
//         : null;

//     if (rawDetails) {
//       for (const item of rawDetails) {
//         if (!item) continue;
//         const chkId = Number(item.chkId ?? item.ChkId ?? item.checkpointId ?? item.CheckpointId);
//         if (!Number.isInteger(chkId) || chkId <= 0) continue;
//         const rawVal = item.value !== undefined ? item.value : item.Value;
//         const dependRaw = item.dependChkId ?? item.DependChkId;
//         entries.push({
//           chkId,
//           value: rawVal !== undefined && rawVal !== null ? String(rawVal).slice(0, 5000) : '',
//           latLong:
//             (item.latLong ?? item.LatLong ?? defaultLatLong) != null
//               ? String(item.latLong ?? item.LatLong ?? defaultLatLong)
//               : null,
//           datetime:
//             (item.datetime ?? item.Datetime ?? defaultDatetime) != null
//               ? String(item.datetime ?? item.Datetime ?? defaultDatetime)
//               : null,
//           dependChkId:
//             dependRaw !== undefined && dependRaw !== null && dependRaw !== '' ? Number(dependRaw) : null
//         });
//       }
//     } else if (body.values && typeof body.values === 'object' && !Array.isArray(body.values)) {
//       for (const [k, v] of Object.entries(body.values)) {
//         const chkId = Number(k);
//         if (!Number.isInteger(chkId) || chkId <= 0) continue;
//         entries.push({
//           chkId,
//           value: v !== undefined && v !== null ? String(v).slice(0, 5000) : '',
//           latLong: defaultLatLong != null ? String(defaultLatLong) : null,
//           datetime: defaultDatetime != null ? String(defaultDatetime) : null,
//           dependChkId: null
//         });
//       }
//     }

//     if (!entries.length) {
//       return res.status(400).json({ message: 'At least one checkpoint detail ({ chkId, value }) is required' });
//     }

//     await conn.beginTransaction();

//     const [hdrRes] = await conn.query(
//       `INSERT INTO transactionhdr
//          (ActivityId, MenuId, Status, VerifierActivityId, ApproverActivityId)
//        VALUES (?, ?, ?, ?, ?)`,
//       [
//         activityId,
//         menuId,
//         status,
//         verifierActivityId !== null && verifierActivityId !== '' ? Number(verifierActivityId) : null,
//         approverActivityId !== null && approverActivityId !== '' ? Number(approverActivityId) : null
//       ]
//     );

//     for (const entry of entries) {
//       await conn.query(
//         `INSERT INTO transactiondtl
//            (ActivityId, ChkId, Value, LatLong, Datetime, DependChkId)
//          VALUES (?, ?, ?, ?, ?, ?)`,
//         [activityId, entry.chkId, entry.value, entry.latLong, entry.datetime, entry.dependChkId]
//       );
//     }

//     await conn.commit();

//     const { typeMap, typeExtMap } = await loadTypeDefinitions();
//     const [[header]] = await pool.query('SELECT * FROM transactionhdr WHERE SRNo = ? LIMIT 1', [hdrRes.insertId]);
//     const [detailRows] = await pool.query(
//       `SELECT
//           d.*,
//           c.Description,
//           c.TypeId,
//           c.Options,
//           c.Mandatory
//        FROM transactiondtl d
//        LEFT JOIN checkpoints c ON c.CheckpointId = d.ChkId
//        WHERE d.ActivityId = ?
//        ORDER BY d.SRNo ASC`,
//       [activityId]
//     );

//     return res.status(201).json({
//       message: 'Form submitted successfully',
//       header,
//       details: detailRows.map((d) => attachTypeInfo(d, typeMap, typeExtMap))
//     });
//   } catch (err) {
//     await conn.rollback();
//     return res.status(500).json({ message: 'Failed to submit form', error: err.message });
//   } finally {
//     conn.release();
//   }
// }

// /**
//  * GET /api/checkpoints/submissions?menuId=1&activityId=...&srNo=...
//  * Returns dynamic checkpoints (with `type` and `typeext`) AND submitted `transactionhdr` + `transactiondtl` values.
//  */
// async function getSubmissionsAndCheckpoints(req, res) {
//   try {
//     const menuId = req.query.menuId !== undefined ? Number(req.query.menuId) : 1;
//     const activityId = req.query.activityId ? String(req.query.activityId).trim() : null;
//     const srNo = req.query.srNo ? Number(req.query.srNo) : null;

//     const typeDefs = await loadTypeDefinitions();
//     const { menu, checkpoints } =
//       Number.isInteger(menuId) && menuId > 0
//         ? await getCheckpointsForMenu(menuId, typeDefs)
//         : { menu: [], checkpoints: [] };

//     const clauses = [];
//     const params = [];
//     if (req.query.menuId !== undefined && Number.isInteger(menuId) && menuId > 0) {
//       clauses.push('MenuId = ?');
//       params.push(menuId);
//     }
//     if (activityId) {
//       clauses.push('ActivityId = ?');
//       params.push(activityId);
//     }
//     if (srNo) {
//       clauses.push('SRNo = ?');
//       params.push(srNo);
//     }

//     const whereSql = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
//     const [hdrRows] = await pool.query(
//       `SELECT *
//        FROM transactionhdr
//        ${whereSql}
//        ORDER BY SRNo DESC
//        LIMIT 100`,
//       params
//     );

//     const activityIds = [...new Set(hdrRows.map((h) => h.ActivityId).filter(Boolean))];
//     let dtlRows = [];
//     if (activityIds.length) {
//       const [rows] = await pool.query(
//         `SELECT
//             d.*,
//             c.Description,
//             c.TypeId,
//             c.Options,
//             c.Mandatory
//          FROM transactiondtl d
//          LEFT JOIN checkpoints c ON c.CheckpointId = d.ChkId
//          WHERE d.ActivityId IN (?)
//          ORDER BY d.SRNo ASC`,
//         [activityIds]
//       );
//       dtlRows = rows.map((d) => attachTypeInfo(d, typeDefs.typeMap, typeDefs.typeExtMap));
//     }

//     const dtlByActivity = new Map();
//     for (const d of dtlRows) {
//       const key = String(d.ActivityId || '');
//       if (!dtlByActivity.has(key)) dtlByActivity.set(key, []);
//       dtlByActivity.get(key).push(d);
//     }

//     const submissions = hdrRows.map((hdr) => ({
//       ...hdr,
//       values: dtlByActivity.get(String(hdr.ActivityId || '')) || []
//     }));

//     return res.json({
//       menuId,
//       menu,
//       checkpoints,
//       submissions
//     });
//   } catch (err) {
//     return res.status(500).json({ message: 'Failed to load checkpoint values', error: err.message });
//   }
// }

// module.exports = {
//   getCheckpointTypes,
//   getCheckpoints,
//   submitTransactionForm,
//   getSubmissionsAndCheckpoints
// };





const pool = require('../config/database');

/**
 * Parse checkpoint IDs:
 * "1,2,3" or "1:2:3"
 */
function parseCheckpointIds(rawText) {
  if (!rawText) return [];

  const seen = new Set();
  const ids = [];

  for (const part of String(rawText).split(/[\s,:;|]+/)) {
    const id = Number(part.trim());

    if (Number.isInteger(id) && id > 0 && !seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  }

  return ids;
}

/**
 * Load checkpoint types.
 */
async function loadTypeDefinitions() {
  const [typeRows] = await pool.query(`
    SELECT *
    FROM \`type\`
    ORDER BY typeId ASC
  `);

  return new Map(
    typeRows.map((item) => [Number(item.typeId), item])
  );
}

/**
 * Attach type information.
 */
function attachTypeInfo(row, typeMap) {
  const typeId =
    row.TypeId !== undefined && row.TypeId !== null
      ? Number(row.TypeId)
      : null;

  const typeObj = typeId ? typeMap.get(typeId) || null : null;

  return {
    ...row,
    TypeName: typeObj?.type || null,
    type: typeObj
  };
}

/**
 * GET /api/checkpoints?menuId=1  |  GET /api/checkpoints/:menuId
 */
async function getCheckpoints(req, res) {
  try {
    const rawMenuId = req.params.menuId !== undefined ? req.params.menuId : req.query.menuId;
    const menuId = Number(rawMenuId);

    if (!Number.isInteger(menuId) || menuId <= 0) {
      return res.status(400).json({
        success: false,
        message: 'Please provide a valid menuId'
      });
    }

    // 1. Get menu configuration.
    const [menuRows] = await pool.query(
      `
        SELECT
          menuId,
          category,
          checkpointId,
          Active,
          Icons,
          Verifier,
          Approver,
          Approver_role,
          verifier_role
        FROM \`menu\`
        WHERE menuId = ?
        LIMIT 1
      `,
      [menuId]
    );

    if (menuRows.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'Menu not found'
      });
    }

    const menu = menuRows[0];

    // 2. If menu is inactive, return no checkpoints.
    if (Number(menu.Active) !== 1) {
      return res.status(200).json({
        success: true,
        message: 'Menu is inactive',
        menu,
        totalCheckpoints: 0,
        checkpoints: []
      });
    }

    // 3. Parse checkpoint IDs from menu.
    const orderedIds = parseCheckpointIds(menu.checkpointId);

    if (orderedIds.length === 0) {
      return res.status(200).json({
        success: true,
        message: 'No checkpoints configured for this menu',
        menu,
        totalCheckpoints: 0,
        checkpoints: []
      });
    }

    // 4. Load checkpoint types.
    const typeMap = await loadTypeDefinitions();

    // 5. Fetch active checkpoints matching menu checkpoint IDs.
    // const [checkpointRows] = await pool.query(
    //   `
    //     SELECT *
    //     FROM checkpoints
    //      WHERE CheckpointId IN (?) AND Active = 1
    //   `,
    //   [orderedIds]
    // );

        const [checkpointRows] = await pool.query(
      `
        SELECT *
        FROM checkpoints
        WHERE CheckpointId IN (?)
      `,
      [orderedIds]
    );

    // 6. Preserve the order configured in menu.checkpointId.
    const checkpointMap = new Map(
      checkpointRows.map((row) => [
        Number(row.CheckpointId),
        row
      ])
    );

    const checkpoints = orderedIds
      .map((id) => checkpointMap.get(id))
      .filter(Boolean)
      .map((row) => attachTypeInfo(row, typeMap));

    return res.status(200).json({
      success: true,
      message: 'Checkpoints fetched successfully',
      menu,
      totalCheckpoints: checkpoints.length,
      checkpoints
    });

  } catch (error) {
    console.error('getCheckpoints error:', error);

    return res.status(500).json({
      success: false,
      message: 'Failed to load checkpoints',
      error: error.message
    });
  }
}



function normalizeCheckpointEntries(body) {
  const rootLatLong = body.LatLong ?? body.latLong ?? null;
  const rootDatetime = body.Datetime ?? body.datetime ?? null;

  const rawList = Array.isArray(body.checkpoints)
    ? body.checkpoints
    : Array.isArray(body.details)
      ? body.details
      : Array.isArray(body.Details)
        ? body.Details
        : null;

  if (rawList) {
    return rawList.map((item) => {
      if (!item || typeof item !== 'object') return null;
      return {
        chkId: Number(item.ChkId ?? item.chkId ?? item.CheckpointId ?? item.checkpointId),
        value: item.Value !== undefined ? item.Value : item.value,
        latLong: item.LatLong ?? item.latLong ?? rootLatLong,
        datetime: item.Datetime ?? item.datetime ?? rootDatetime,
        dependChkId: item.DependChkId ?? item.dependChkId ?? item.DependentChkId ?? item.dependentChkId ?? null
      };
    });
  }

  if (body.values && typeof body.values === 'object' && !Array.isArray(body.values)) {
    return Object.entries(body.values).map(([k, v]) => ({
      chkId: Number(k),
      value: v,
      latLong: rootLatLong,
      datetime: rootDatetime,
      dependChkId: null
    }));
  }

  return null;
}

/**
 * POST /api/checkpoints/report-submit  |  POST /api/checkpoints/submit
 * Validates dynamic checkpoints for MenuId and saves header (`transactionhdr`)
 * and all checkpoint values (`transactiondtl`).
 */
async function submitCheckpoints(req, res) {
  const body = req.body || {};
  const menuId = Number(body.MenuId ?? body.menuId);
  const rawActivityId = body.ActivityId ?? body.activityId;
  const activityId =
    rawActivityId !== undefined && rawActivityId !== null && String(rawActivityId).trim()
      ? String(rawActivityId).trim().slice(0, 255)
      : `ACT-${Date.now()}-${Math.floor(1000 + Math.random() * 9000)}`;

  const status = String(body.Status ?? body.status ?? 'Submitted').trim().slice(0, 20) || 'Submitted';
  const rawVerifierActivityId = body.VerifierActivityId ?? body.verifierActivityId;
  const rawApproverActivityId = body.ApproverActivityId ?? body.approverActivityId;
  const verifierActivityId =
    rawVerifierActivityId !== undefined && rawVerifierActivityId !== null && rawVerifierActivityId !== ''
      ? Number(rawVerifierActivityId)
      : null;
  const approverActivityId =
    rawApproverActivityId !== undefined && rawApproverActivityId !== null && rawApproverActivityId !== ''
      ? Number(rawApproverActivityId)
      : null;

  const submittedItems = normalizeCheckpointEntries(body);

  if (!Number.isInteger(menuId) || menuId <= 0 || !Array.isArray(submittedItems)) {
    return res.status(400).json({
      success: false,
      message: 'Valid MenuId and checkpoints array are required'
    });
  }

  if (submittedItems.length === 0) {
    return res.status(400).json({
      success: false,
      message: 'Please provide at least one checkpoint'
    });
  }

  let conn;

  try {
    conn = await pool.getConnection();
    await conn.beginTransaction();

    // 1. Check menu exists and is active
    const [menuRows] = await conn.query(
      `SELECT menuId, category, checkpointId, Active
       FROM \`menu\`
       WHERE menuId = ?
       LIMIT 1`,
      [menuId]
    );

    if (!menuRows.length) {
      await conn.rollback();
      return res.status(404).json({
        success: false,
        message: 'Menu not found'
      });
    }

    const menu = menuRows[0];

    if (Number(menu.Active) !== 1) {
      await conn.rollback();
      return res.status(400).json({
        success: false,
        message: 'This menu is inactive'
      });
    }

    // 2. Get ordered checkpoint IDs configured for this menu
    const allowedIds = parseCheckpointIds(menu.checkpointId);

    if (!allowedIds.length) {
      await conn.rollback();
      return res.status(400).json({
        success: false,
        message: 'No checkpoints configured for this menu'
      });
    }

    // 3. Prevent duplicate submissions for an existing ActivityId
    const [existingHdr] = await conn.query(
      `SELECT SRNo FROM transactionhdr WHERE ActivityId = ? LIMIT 1`,
      [activityId]
    );
    const [existingDtl] = await conn.query(
      `SELECT SRNo FROM transactiondtl WHERE ActivityId = ? LIMIT 1`,
      [activityId]
    );
    if (existingHdr.length > 0 || existingDtl.length > 0) {
      await conn.rollback();
      return res.status(409).json({
        success: false,
        message: `Form already submitted for ActivityId ${activityId}`
      });
    }

    // 4. Validate submitted checkpoint items against allowedIds
    const submittedMap = new Map();

    for (const item of submittedItems) {
      if (!item || !Number.isInteger(item.chkId) || item.chkId <= 0) {
        await conn.rollback();
        return res.status(400).json({
          success: false,
          message: 'Invalid ChkId provided'
        });
      }

      if (submittedMap.has(item.chkId)) {
        await conn.rollback();
        return res.status(400).json({
          success: false,
          message: `Duplicate checkpoint ID: ${item.chkId}`
        });
      }

      if (!allowedIds.includes(item.chkId)) {
        await conn.rollback();
        return res.status(400).json({
          success: false,
          message: `Checkpoint ${item.chkId} does not belong to this menu`
        });
      }

      submittedMap.set(item.chkId, item);
    }

    // 5. Fetch active checkpoints configured in this menu
    const [checkpointRows] = await conn.query(
      `SELECT CheckpointId, Description, Mandatory, Options, Active
       FROM checkpoints
       WHERE CheckpointId IN (?) AND Active = 1`,
      [allowedIds]
    );

    const checkpointMap = new Map(
      checkpointRows.map((row) => [Number(row.CheckpointId), row])
    );

    // Ensure every explicitly submitted ChkId refers to an active checkpoint
    for (const chkId of submittedMap.keys()) {
      if (!checkpointMap.has(chkId)) {
        await conn.rollback();
        return res.status(400).json({
          success: false,
          message: `Checkpoint ${chkId} is inactive or does not exist`
        });
      }
    }

    // 6. Validate mandatory fields and build transactiondtl records in menu order
    const records = [];

    for (const chkId of allowedIds) {
      const definition = checkpointMap.get(chkId);
      if (!definition) continue;

      const submitted = submittedMap.get(chkId);
      const rawValue = submitted ? submitted.value : null;

      const isEmptyArray = Array.isArray(rawValue) && rawValue.length === 0;
      const isEmptyString = typeof rawValue === 'string' && !rawValue.trim();

      if (
        Number(definition.Mandatory) === 1 &&
        (rawValue === null || rawValue === undefined || isEmptyString || isEmptyArray)
      ) {
        await conn.rollback();
        return res.status(400).json({
          success: false,
          message: `${definition.Description} is required`,
          ChkId: chkId
        });
      }

      let finalValue = '';
      if (Array.isArray(rawValue)) {
        finalValue = rawValue
          .map((v) => (v !== null && v !== undefined ? String(v).trim() : ''))
          .filter(Boolean)
          .join(',')
          .slice(0, 5000);
      } else if (rawValue !== null && rawValue !== undefined) {
        finalValue = String(rawValue).slice(0, 5000);
      }

      if (Number(definition.Mandatory) === 1 && !finalValue.trim()) {
        await conn.rollback();
        return res.status(400).json({
          success: false,
          message: `${definition.Description} is required`,
          ChkId: chkId
        });
      }

      const rawDepend = submitted?.dependChkId;
      const dependChkId =
        rawDepend !== null && rawDepend !== undefined && rawDepend !== '' && Number.isInteger(Number(rawDepend))
          ? Number(rawDepend)
          : null;

      records.push({
        ChkId: chkId,
        Description: definition.Description,
        Value: finalValue,
        LatLong: submitted?.latLong != null ? String(submitted.latLong) : null,
        Datetime: submitted?.datetime != null && String(submitted.datetime).trim() ? String(submitted.datetime).trim() : null,
        DependChkId: dependChkId
      });
    }

    if (records.length === 0) {
      await conn.rollback();
      return res.status(400).json({
        success: false,
        message: 'No active checkpoints available'
      });
    }

    // 7. Insert header record into transactionhdr
    const [hdrRes] = await conn.query(
      `INSERT INTO transactionhdr
         (ActivityId, MenuId, Status, VerifierActivityId, ApproverActivityId)
       VALUES (?, ?, ?, ?, ?)`,
      [
        activityId,
        menuId,
        status,
        Number.isInteger(verifierActivityId) ? verifierActivityId : null,
        Number.isInteger(approverActivityId) ? approverActivityId : null
      ]
    );

    // 8. Insert all checkpoint answers into transactiondtl
    const insertDtlQuery = `
      INSERT INTO transactiondtl
        (ActivityId, ChkId, \`Value\`, LatLong, \`Datetime\`, DependChkId, MenuId)
      VALUES (?, ?, ?, ?, COALESCE(?, DATE_FORMAT(NOW(), '%Y-%m-%d %H:%i:%s')), ?, ?)
    `;

    for (const record of records) {
      await conn.query(insertDtlQuery, [
        activityId,
        record.ChkId,
        record.Value,
        record.LatLong,
        record.Datetime,
        record.DependChkId,
        menuId
      ]);
    }

    await conn.commit();

    const [[header]] = await pool.query(
      `SELECT * FROM transactionhdr WHERE SRNo = ? LIMIT 1`,
      [hdrRes.insertId]
    );

    return res.status(201).json({
      success: true,
      message: 'Checkpoints submitted successfully',
      ActivityId: activityId,
      MenuId: menuId,
      header,
      totalSaved: records.length,
      savedCheckpoints: records.map((record) => ({
        ChkId: record.ChkId,
        Description: record.Description,
        Value: record.Value,
        LatLong: record.LatLong,
        DependChkId: record.DependChkId
      }))
    });
  } catch (error) {
    if (conn) {
      try {
        await conn.rollback();
      } catch (_) {}
    }
    console.error('submitCheckpoints error:', error);

    return res.status(500).json({
      success: false,
      message: 'Failed to submit checkpoints',
      error: error.message
    });
  } finally {
    if (conn) {
      conn.release();
    }
  }
}

/**
 * GET /api/checkpoints/form-data  |  GET /api/checkpoints/form-data/:activityId
 * Returns submitted form records from `transactionhdr` and `transactiondtl`,
 * enriched with checkpoint definitions and `type` metadata.
 */
async function getFormData(req, res) {
  try {
    const rawMenuId = req.query.menuId ?? req.query.MenuId;
    const rawSrNo = req.query.srNo ?? req.query.SRNo;
    const rawActivityId =
      req.params.activityId ?? req.query.activityId ?? req.query.ActivityId;

    const menuId = rawMenuId !== undefined && rawMenuId !== '' ? Number(rawMenuId) : null;
    const srNo = rawSrNo !== undefined && rawSrNo !== '' ? Number(rawSrNo) : null;
    const activityId =
      rawActivityId !== undefined && rawActivityId !== null && String(rawActivityId).trim()
        ? String(rawActivityId).trim()
        : null;

    if (menuId !== null && (!Number.isInteger(menuId) || menuId <= 0)) {
      return res.status(400).json({
        success: false,
        message: 'Please provide a valid menuId'
      });
    }

    if (srNo !== null && (!Number.isInteger(srNo) || srNo <= 0)) {
      return res.status(400).json({
        success: false,
        message: 'Please provide a valid srNo'
      });
    }

    const parsedLimit = Number(req.query.limit);
    const parsedOffset = Number(req.query.offset);
    const limit = Number.isInteger(parsedLimit) && parsedLimit > 0 ? Math.min(parsedLimit, 200) : 50;
    const offset = Number.isInteger(parsedOffset) && parsedOffset >= 0 ? parsedOffset : 0;

    const hdrClauses = [];
    const hdrParams = [];

    if (menuId !== null) {
      hdrClauses.push('h.MenuId = ?');
      hdrParams.push(menuId);
    }
    if (activityId !== null) {
      hdrClauses.push('h.ActivityId = ?');
      hdrParams.push(activityId);
    }
    if (srNo !== null) {
      hdrClauses.push('h.SRNo = ?');
      hdrParams.push(srNo);
    }

    const hdrWhere = hdrClauses.length ? `WHERE ${hdrClauses.join(' AND ')}` : '';
    const [hdrRows] = await pool.query(
      `SELECT
         h.SRNo,
         h.ActivityId,
         h.MenuId,
         m.category,
         h.Status,
         h.VerifierActivityId,
         h.ApproverActivityId,
         h.ServerDateTime
       FROM transactionhdr h
       LEFT JOIN \`menu\` m ON m.menuId = h.MenuId
       ${hdrWhere}
       ORDER BY h.SRNo DESC
       LIMIT ? OFFSET ?`,
      [...hdrParams, limit, offset]
    );

    let headers = hdrRows;

    // Fallback if rows exist in transactiondtl without a transactionhdr row
    if (headers.length === 0 && srNo === null) {
      const dtlFallbackClauses = [];
      const dtlFallbackParams = [];

      if (menuId !== null) {
        dtlFallbackClauses.push('d.MenuId = ?');
        dtlFallbackParams.push(menuId);
      }
      if (activityId !== null) {
        dtlFallbackClauses.push('d.ActivityId = ?');
        dtlFallbackParams.push(activityId);
      }

      const dtlWhere = dtlFallbackClauses.length
        ? `WHERE ${dtlFallbackClauses.join(' AND ')}`
        : '';

      const [fallbackRows] = await pool.query(
        `SELECT
           NULL AS SRNo,
           d.ActivityId,
           MAX(d.MenuId) AS MenuId,
           MAX(m.category) AS category,
           NULL AS Status,
           NULL AS VerifierActivityId,
           NULL AS ApproverActivityId,
           MAX(d.\`Datetime\`) AS ServerDateTime
         FROM transactiondtl d
         LEFT JOIN \`menu\` m ON m.menuId = d.MenuId
         ${dtlWhere}
         GROUP BY d.ActivityId
         ORDER BY MAX(d.SRNo) DESC
         LIMIT ? OFFSET ?`,
        [...dtlFallbackParams, limit, offset]
      );

      headers = fallbackRows.filter((row) => row.ActivityId !== null && row.ActivityId !== '');
    }

    if (headers.length === 0) {
      if (req.params.activityId) {
        return res.status(404).json({
          success: false,
          message: `No form data found for ActivityId ${activityId}`
        });
      }

      return res.status(200).json({
        success: true,
        message: 'No form submissions found',
        totalSubmissions: 0,
        submissions: []
      });
    }

    const activityIds = [...new Set(headers.map((h) => h.ActivityId).filter(Boolean))];
    const typeMap = await loadTypeDefinitions();

    let dtlRows = [];
    if (activityIds.length > 0) {
      const [rows] = await pool.query(
        `SELECT
           d.SRNo,
           d.ActivityId,
           d.ChkId,
           d.\`Value\`,
           d.LatLong,
           d.\`Datetime\`,
           d.DependChkId,
           d.MenuId,
           c.Description,
           c.TypeId,
           c.Options,
           c.Mandatory,
           c.Editable,
           c.Dependent,
           c.Logic
         FROM transactiondtl d
         LEFT JOIN checkpoints c ON c.CheckpointId = d.ChkId
         WHERE d.ActivityId IN (?)
         ORDER BY d.SRNo ASC`,
        [activityIds]
      );

      dtlRows = rows.map((row) => attachTypeInfo(row, typeMap));
    }

    const dtlByActivity = new Map();
    for (const row of dtlRows) {
      const key = String(row.ActivityId);
      if (!dtlByActivity.has(key)) dtlByActivity.set(key, []);
      dtlByActivity.get(key).push(row);
    }

    const submissions = headers.map((hdr) => {
      const checkpoints = dtlByActivity.get(String(hdr.ActivityId)) || [];
      return {
        ...hdr,
        totalCheckpoints: checkpoints.length,
        checkpoints
      };
    });

    return res.status(200).json({
      success: true,
      message: 'Form data fetched successfully',
      totalSubmissions: submissions.length,
      submissions
    });
  } catch (error) {
    console.error('getFormData error:', error);

    return res.status(500).json({
      success: false,
      message: 'Failed to load form data',
      error: error.message
    });
  }
}

module.exports = {
  getCheckpoints,
  submitCheckpoints,
  getFormData
};
