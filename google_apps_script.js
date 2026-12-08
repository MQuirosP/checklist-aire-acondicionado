/**
 * GOOGLE APPS SCRIPT - PERSISTENCIA SEGURA DE CHECKLIST DE AIRE ACONDICIONADO, CLIENTES, TÉCNICOS Y CATÁLOGO DE EQUIPOS
 */

function jsonOut_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function getScriptSalt_() {
  var props = PropertiesService.getScriptProperties();
  var salt = props.getProperty('APP_PIN_SALT');
  if (!salt) {
    salt = Utilities.getUuid() + '-' + new Date().getTime();
    props.setProperty('APP_PIN_SALT', salt);
  }
  return salt;
}

function hashPin_(pin) {
  var cleanPin = String(pin || '').trim();
  var raw = getScriptSalt_() + ':' + cleanPin;
  var digest = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, raw, Utilities.Charset.UTF_8);
  var hex = digest.map(function(b) {
    var v = (b < 0 ? b + 256 : b).toString(16);
    return v.length === 1 ? '0' + v : v;
  }).join('');
  return 'sha256:' + hex;
}

function verifyPin_(storedVal, inputPin) {
  var stored = String(storedVal || '').replace(/^'/, '').trim();
  var input = String(inputPin || '').trim();
  if (!input || !stored) return { valid: false, needsMigration: false };
  if (stored.indexOf('sha256:') === 0) {
    return { valid: hashPin_(input) === stored, needsMigration: false };
  }
  // Migración transparente desde PIN legado en texto plano
  var normalizedStored = stored.length < 4 && /^\d+$/.test(stored) ? ('0000' + stored).slice(-4) : stored;
  var normalizedInput = input.length < 4 && /^\d+$/.test(input) ? ('0000' + input).slice(-4) : input;
  return { valid: normalizedStored === normalizedInput, needsMigration: true };
}

function isAdminRole_(rol) {
  return String(rol || '').toLowerCase().indexOf('admin') !== -1;
}

function createSession_(user) {
  var props = PropertiesService.getScriptProperties();
  var token = 'ST-' + Utilities.getUuid();
  var now = new Date().getTime();
  var sessionObj = {
    userId: String(user.id || ''),
    nombre: String(user.nombre || ''),
    rol: String(user.rol || 'Técnico'),
    exp: now + (12 * 60 * 60 * 1000) // 12 horas
  };
  props.setProperty('sess_' + token, JSON.stringify(sessionObj));
  return token;
}

function getSession_(token) {
  if (!token) return null;
  var cleanToken = String(token).trim();
  if (!cleanToken) return null;
  var props = PropertiesService.getScriptProperties();
  var raw = props.getProperty('sess_' + cleanToken);
  if (!raw) return null;
  try {
    var parsed = JSON.parse(raw);
    if (!parsed || !parsed.exp || parsed.exp < new Date().getTime()) {
      props.deleteProperty('sess_' + cleanToken);
      return null;
    }
    return parsed;
  } catch (e) {
    return null;
  }
}

function requireSession_(token, requireAdmin) {
  var session = getSession_(token);
  if (!session) {
    return { ok: false, error: 'Sesión inválida o expirada. Inicia sesión nuevamente.' };
  }
  if (requireAdmin && !isAdminRole_(session.rol)) {
    return { ok: false, error: 'Permisos insuficientes: se requiere rol Administrador.' };
  }
  return { ok: true, session: session };
}

function sanitizeCell_(val) {
  if (val === null || val === undefined) return '';
  if (typeof val === 'number' || val instanceof Date) return val;
  var s = String(val);
  if (s.indexOf('data:image/') === 0) return s;
  if (/^-\d+(\.\d+)?$/.test(s.trim())) return s;
  if (/^[=+\-@\t\r]/.test(s)) {
    return "'" + s;
  }
  return s;
}

function matchName_(a, b) {
  var na = String(a || '').toLowerCase().trim();
  var nb = String(b || '').toLowerCase().trim();
  return na && nb && (na === nb || na.indexOf(nb) !== -1 || nb.indexOf(na) !== -1);
}

function doPost(e) {
  var lock = LockService.getScriptLock();
  lock.tryLock(10000);

  try {
    var data = {};
    if (e && e.postData && e.postData.contents) {
      try {
        data = JSON.parse(e.postData.contents);
      } catch (err) {
        data = e.parameter || {};
      }
    } else if (e && e.parameter) {
      data = e.parameter;
    }

    var ss = SpreadsheetApp.getActiveSpreadsheet();
    var reqToken = data.token || data.sessionToken || (e && e.parameter && (e.parameter.token || e.parameter.sessionToken)) || '';

    // 0. LOGIN EN SERVIDOR CON RATE LIMITING Y HASHING
    if (data.action === 'login') {
      var loginUserId = String(data.userId || data.id || '').trim();
      var loginPin = String(data.pin || '').trim();
      if (!loginUserId || !loginPin) {
        return jsonOut_({ result: 'error', error: 'Usuario y PIN son requeridos.' });
      }

      var cache = CacheService.getScriptCache();
      var failKey = 'pin_fail_' + loginUserId;
      var failCount = parseInt(cache.get(failKey) || '0', 10);
      if (failCount >= 5) {
        return jsonOut_({ result: 'error', error: 'Demasiados intentos fallidos. Espera 5 minutos antes de reintentar.' });
      }

      var userSheet = ss.getSheetByName('Usuarios');
      if (!userSheet) {
        return jsonOut_({ result: 'error', error: 'No hay usuarios registrados.' });
      }
      var rows = userSheet.getDataRange().getValues();
      for (var i = 1; i < rows.length; i++) {
        var rId = String(rows[i][0] || '').trim();
        var rName = String(rows[i][1] || '').trim();
        var rEstado = String(rows[i][5] || 'Activo').trim();
        if (rId === loginUserId || rName === loginUserId) {
          if (rEstado === 'Inactivo') {
            return jsonOut_({ result: 'error', error: 'Este usuario está inactivo.' });
          }
          var check = verifyPin_(rows[i][2], loginPin);
          if (!check.valid) {
            cache.put(failKey, String(failCount + 1), 300);
            return jsonOut_({ result: 'error', error: 'PIN incorrecto.', attemptsRemaining: Math.max(0, 4 - failCount) });
          }
          cache.remove(failKey);
          if (check.needsMigration) {
            userSheet.getRange(i + 1, 3).setNumberFormat('@').setValue(hashPin_(loginPin));
          }
          var userObj = { id: rId || rName, nombre: rName, rol: String(rows[i][3] || 'Técnico').trim() };
          var newToken = createSession_(userObj);
          return jsonOut_({ result: 'success', token: newToken, user: userObj });
        }
      }
      return jsonOut_({ result: 'error', error: 'Usuario no encontrado.' });
    }

    // 0.0.1 LOGIN BIOMÉTRICO CON TOKEN DE DISPOSITIVO (OPCIÓN B)
    if (data.action === 'biometric_login') {
      var bioUserId = String(data.userId || data.id || '').trim();
      var devToken = String(data.deviceToken || '').trim();
      if (!bioUserId || !devToken) {
        return jsonOut_({ result: 'error', error: 'Credencial de dispositivo requerida.' });
      }
      var props = PropertiesService.getScriptProperties();
      var rawDev = props.getProperty('bio_dev_' + devToken);
      if (!rawDev) {
        return jsonOut_({ result: 'error', error: 'Dispositivo no vinculado o sesión biométrica expirada. Ingresa con tu PIN.' });
      }
      var devObj = null;
      try { devObj = JSON.parse(rawDev); } catch (e) {}
      var nowMs = new Date().getTime();
      if (!devObj || devObj.userId !== bioUserId || !devObj.exp || devObj.exp < nowMs) {
        props.deleteProperty('bio_dev_' + devToken);
        return jsonOut_({ result: 'error', error: 'Token biométrico expirado. Ingresa con tu PIN.' });
      }
      var revokedAt = parseInt(props.getProperty('bio_revoked_at_' + bioUserId) || '0', 10);
      if (revokedAt && devObj.iat && devObj.iat < revokedAt) {
        props.deleteProperty('bio_dev_' + devToken);
        return jsonOut_({ result: 'error', error: 'Tu acceso biométrico fue revocado tras un cambio de PIN o estado. Ingresa con tu PIN.' });
      }

      var userSheet = ss.getSheetByName('Usuarios');
      if (!userSheet) return jsonOut_({ result: 'error', error: 'Usuario no encontrado.' });
      var rows = userSheet.getDataRange().getValues();
      for (var i = 1; i < rows.length; i++) {
        var rId = String(rows[i][0] || '').trim();
        var rName = String(rows[i][1] || '').trim();
        var rEstado = String(rows[i][5] || 'Activo').trim();
        if (rId === bioUserId || rName === bioUserId) {
          if (rEstado === 'Inactivo') {
            return jsonOut_({ result: 'error', error: 'Este usuario está inactivo.' });
          }
          var userObj = { id: rId || rName, nombre: rName, rol: String(rows[i][3] || 'Técnico').trim() };
          var newToken = createSession_(userObj);
          return jsonOut_({ result: 'success', token: newToken, user: userObj });
        }
      }
      return jsonOut_({ result: 'error', error: 'Usuario no encontrado.' });
    }

    // 0.1 LOGOUT
    if (data.action === 'logout') {
      if (reqToken) {
        PropertiesService.getScriptProperties().deleteProperty('sess_' + String(reqToken).trim());
      }
      return jsonOut_({ result: 'success' });
    }

    // 1. Guardar nuevo cliente si action === 'add_cliente'
    if (data.action === 'add_cliente') {
      var auth = requireSession_(reqToken, false);
      if (!auth.ok) return jsonOut_({ result: 'error', error: auth.error, code: 401 });
      var clientSheet = ss.getSheetByName('Clientes') || ss.insertSheet('Clientes');
      initClientSheetIfNeeded(clientSheet);
      var clientId = "CLI-" + (clientSheet.getLastRow() > 0 ? clientSheet.getLastRow() : 1);
      var creadorVal = auth.session.userId || auth.session.nombre || "Sistema";
      clientSheet.appendRow([
        clientId,
        sanitizeCell_(data.nombre || ""),
        sanitizeCell_(data.ubicacion || ""),
        sanitizeCell_(data.telefono || ""),
        sanitizeCell_(data.correo || ""),
        "Activo",
        new Date(),
        creadorVal
      ]);
      return jsonOut_({ "result": "success", "id": clientId, "creadorId": creadorVal });
    }

    // 2. Soft-delete / Toggle estado de cliente (Activo <-> Inactivo)
    if (data.action === 'toggle_cliente') {
      var auth = requireSession_(reqToken, false);
      if (!auth.ok) return jsonOut_({ result: 'error', error: auth.error, code: 401 });
      var clientSheet = ss.getSheetByName('Clientes');
      if (clientSheet) {
        var rows = clientSheet.getDataRange().getValues();
        for (var i = 1; i < rows.length; i++) {
          var rowId = (rows[i][0] || "").toString().trim();
          var rowName = (rows[i][1] || "").toString().trim();
          if (rowId === data.id || rowName === data.nombre || rowName === data.id) {
            var newStatus = data.estado || (rows[i][5] === "Inactivo" ? "Activo" : "Inactivo");
            clientSheet.getRange(i + 1, 6).setValue(newStatus);
            return jsonOut_({ "result": "success", "id": rowId, "estado": newStatus });
          }
        }
      }
      return jsonOut_({ "result": "error", "error": "Cliente no encontrado" });
    }

    // 2.1 Editar datos de cliente
    if (data.action === 'edit_cliente') {
      var auth = requireSession_(reqToken, false);
      if (!auth.ok) return jsonOut_({ result: 'error', error: auth.error, code: 401 });
      var clientSheet = ss.getSheetByName('Clientes');
      if (clientSheet) {
        initClientSheetIfNeeded(clientSheet);
        var rows = clientSheet.getDataRange().getValues();
        for (var i = 1; i < rows.length; i++) {
          var rowId = (rows[i][0] || "").toString().trim();
          var rowName = (rows[i][1] || "").toString().trim();
          if (rowId === data.id || rowName === data.id || rowName === data.nombreOld) {
            if (data.nombre) clientSheet.getRange(i + 1, 2).setValue(sanitizeCell_(data.nombre));
            if (data.ubicacion !== undefined) clientSheet.getRange(i + 1, 3).setValue(sanitizeCell_(data.ubicacion));
            if (data.telefono !== undefined) clientSheet.getRange(i + 1, 4).setValue(sanitizeCell_(data.telefono));
            if (data.correo !== undefined) clientSheet.getRange(i + 1, 5).setValue(sanitizeCell_(data.correo));
            return jsonOut_({ "result": "success", "id": rowId });
          }
        }
      }
      return jsonOut_({ "result": "error", "error": "Cliente no encontrado" });
    }

    // 3. Guardar nuevo técnico si action === 'add_tecnico'
    if (data.action === 'add_tecnico') {
      var auth = requireSession_(reqToken, false);
      if (!auth.ok) return jsonOut_({ result: 'error', error: auth.error, code: 401 });
      var tecSheet = ss.getSheetByName('Técnicos') || ss.insertSheet('Técnicos');
      initTechnicianSheetIfNeeded(tecSheet);
      var tecId = "TEC-" + (tecSheet.getLastRow() > 0 ? tecSheet.getLastRow() : 1);
      tecSheet.appendRow([tecId, sanitizeCell_(data.nombre || ""), sanitizeCell_(data.cedula || ""), sanitizeCell_(data.telefono || ""), "Activo", new Date()]);
      return jsonOut_({ "result": "success", "id": tecId });
    }

    // 4. Soft-delete / Toggle estado de técnico (Activo <-> Inactivo)
    if (data.action === 'toggle_tecnico') {
      var auth = requireSession_(reqToken, true);
      if (!auth.ok) return jsonOut_({ result: 'error', error: auth.error, code: 401 });
      var tecSheet = ss.getSheetByName('Técnicos');
      if (tecSheet) {
        var rows = tecSheet.getDataRange().getValues();
        for (var i = 1; i < rows.length; i++) {
          var rowId = (rows[i][0] || "").toString().trim();
          var rowName = (rows[i][1] || "").toString().trim();
          if (rowId === data.id || rowName === data.nombre || rowName === data.id) {
            var newStatus = data.estado || (rows[i][4] === "Inactivo" ? "Activo" : "Inactivo");
            tecSheet.getRange(i + 1, 5).setValue(newStatus);
            return jsonOut_({ "result": "success", "id": rowId, "estado": newStatus });
          }
        }
      }
      return jsonOut_({ "result": "error", "error": "Técnico no encontrado" });
    }

    // 4.1 Editar datos de técnico
    if (data.action === 'edit_tecnico') {
      var auth = requireSession_(reqToken, true);
      if (!auth.ok) return jsonOut_({ result: 'error', error: auth.error, code: 401 });
      var tecSheet = ss.getSheetByName('Técnicos');
      if (tecSheet) {
        var rows = tecSheet.getDataRange().getValues();
        for (var i = 1; i < rows.length; i++) {
          var rowId = (rows[i][0] || "").toString().trim();
          var rowName = (rows[i][1] || "").toString().trim();
          if (rowId === data.id || rowName === data.id || rowName === data.nombreOld) {
            if (data.nombre) tecSheet.getRange(i + 1, 2).setValue(sanitizeCell_(data.nombre));
            if (data.cedula !== undefined) tecSheet.getRange(i + 1, 3).setValue(sanitizeCell_(data.cedula));
            if (data.telefono !== undefined) tecSheet.getRange(i + 1, 4).setValue(sanitizeCell_(data.telefono));
            return jsonOut_({ "result": "success", "id": rowId });
          }
        }
      }
      return jsonOut_({ "result": "error", "error": "Técnico no encontrado" });
    }

    // 5. Guardar nuevo tipo de equipo en Catálogo de Equipos
    if (data.action === 'add_equipo') {
      var auth = requireSession_(reqToken, false);
      if (!auth.ok) return jsonOut_({ result: 'error', error: auth.error, code: 401 });
      var eqSheet = ss.getSheetByName('Catálogo de Equipos') || ss.insertSheet('Catálogo de Equipos');
      initEquipmentSheetIfNeeded(eqSheet);
      var eqId = "EQ-" + (eqSheet.getLastRow() > 0 ? eqSheet.getLastRow() : 1);
      var creadorVal = auth.session.userId || auth.session.nombre || "Sistema";
      eqSheet.appendRow([eqId, sanitizeCell_(data.nombre || ""), sanitizeCell_(data.descripcion || ""), "Activo", new Date(), creadorVal]);
      return jsonOut_({ "result": "success", "id": eqId, "creador": creadorVal });
    }

    // 6. Editar tipo de equipo
    if (data.action === 'edit_equipo') {
      var auth = requireSession_(reqToken, false);
      if (!auth.ok) return jsonOut_({ result: 'error', error: auth.error, code: 401 });
      var eqSheet = ss.getSheetByName('Catálogo de Equipos');
      if (eqSheet) {
        var rows = eqSheet.getDataRange().getValues();
        for (var i = 1; i < rows.length; i++) {
          var rowId = (rows[i][0] || "").toString().trim();
          var rowName = (rows[i][1] || "").toString().trim();
          var rowCreator = (rows[i][5] || "").toString().trim();
          if (rowId === data.id || rowName === data.id || rowName === data.nombreOld) {
            if (!isAdminRole_(auth.session.rol) && rowCreator !== auth.session.userId && rowCreator !== auth.session.nombre) {
              return jsonOut_({ result: 'error', error: 'No autorizado para editar este equipo base.', code: 403 });
            }
            if (data.nombre) eqSheet.getRange(i + 1, 2).setValue(sanitizeCell_(data.nombre));
            if (data.descripcion !== undefined) eqSheet.getRange(i + 1, 3).setValue(sanitizeCell_(data.descripcion));
            return jsonOut_({ "result": "success", "id": rowId });
          }
        }
      }
      return jsonOut_({ "result": "error", "error": "Equipo no encontrado" });
    }

    // 7. Soft-delete / Toggle estado de equipo (Activo <-> Inactivo)
    if (data.action === 'toggle_equipo') {
      var auth = requireSession_(reqToken, false);
      if (!auth.ok) return jsonOut_({ result: 'error', error: auth.error, code: 401 });
      var eqSheet = ss.getSheetByName('Catálogo de Equipos');
      if (eqSheet) {
        var rows = eqSheet.getDataRange().getValues();
        for (var i = 1; i < rows.length; i++) {
          var rowId = (rows[i][0] || "").toString().trim();
          var rowCreator = (rows[i][5] || "").toString().trim();
          if (rowId === data.id) {
            if (!isAdminRole_(auth.session.rol) && rowCreator !== auth.session.userId && rowCreator !== auth.session.nombre) {
              return jsonOut_({ result: 'error', error: 'No autorizado para modificar este equipo base.', code: 403 });
            }
            var newStatus = data.estado || (rows[i][3] === "Inactivo" ? "Activo" : "Inactivo");
            eqSheet.getRange(i + 1, 4).setValue(newStatus);
            return jsonOut_({ "result": "success", "id": rowId, "estado": newStatus });
          }
        }
      }
      return jsonOut_({ "result": "error", "error": "Equipo no encontrado" });
    }

    // 7. Guardar o actualizar Usuario (action === 'add_user')
    if (data.action === 'add_user') {
      var userSheet = ss.getSheetByName('Usuarios') || ss.insertSheet('Usuarios');
      initUserSheetIfNeeded(userSheet);
      var rows = userSheet.getDataRange().getValues();
      var isInitialBootstrap = rows.length <= 1;

      var assignedRole = data.rol || "Técnico";
      if (!isInitialBootstrap) {
        // Si ya existen usuarios, SOLO un Administrador autenticado puede crear/editar usuarios con cualquier rol,
        // o un registro público nuevo solo puede crear rol 'Técnico' (sin sobreescribir usuarios existentes).
        var authAdmin = requireSession_(reqToken, true);
        if (!authAdmin.ok) {
          assignedRole = "Técnico";
        }
      } else {
        assignedRole = "Administrador";
      }

      var userId = data.id || ("USR-" + (userSheet.getLastRow() > 0 ? userSheet.getLastRow() : 1));
      var existingRowIndex = -1;
      for (var u = 1; u < rows.length; u++) {
        if ((rows[u][0] || "").toString().trim() === userId || (rows[u][1] || "").toString().trim().toLowerCase() === (data.nombre || "").toString().trim().toLowerCase()) {
          existingRowIndex = u + 1;
          break;
        }
      }

      if (existingRowIndex !== -1) {
        var authAdminUpdate = requireSession_(reqToken, true);
        if (!authAdminUpdate.ok) {
          return jsonOut_({ result: 'error', error: 'No autorizado para modificar usuarios existentes.', code: 401 });
        }
        if (data.nombre) userSheet.getRange(existingRowIndex, 2).setValue(sanitizeCell_(data.nombre));
        if (data.pin && data.pin !== '••••') userSheet.getRange(existingRowIndex, 3).setNumberFormat('@').setValue(hashPin_(data.pin));
        if (data.rol) userSheet.getRange(existingRowIndex, 4).setValue(data.rol);
        if (data.biometria) userSheet.getRange(existingRowIndex, 5).setValue(data.biometria);
        if (data.estado) userSheet.getRange(existingRowIndex, 6).setValue(data.estado);
      } else {
        var pinToStore = hashPin_(data.pin || "1234");
        userSheet.appendRow([userId, sanitizeCell_(data.nombre || ""), pinToStore, assignedRole, data.biometria || "", "Activo", new Date()]);
      }

      // Sincronizar automáticamente con la pestaña Técnicos si el rol es Técnico
      var userRol = (assignedRole || "Técnico").toString().trim().toLowerCase();
      var userName = (data.nombre || (existingRowIndex !== -1 ? userSheet.getRange(existingRowIndex, 2).getValue() : "")).toString().trim();
      if (userRol.indexOf('tec') !== -1 && userName) {
        var tecSheet = ss.getSheetByName('Técnicos') || ss.insertSheet('Técnicos');
        initTechnicianSheetIfNeeded(tecSheet);
        var tecRows = tecSheet.getDataRange().getValues();
        var tecExists = false;
        for (var t = 1; t < tecRows.length; t++) {
          var tName = (tecRows[t][1] || "").toString().trim().toLowerCase();
          if (tName === userName.toLowerCase()) {
            tecExists = true;
            if (data.estado) tecSheet.getRange(t + 1, 5).setValue(data.estado);
            break;
          }
        }
        if (!tecExists) {
          var tecId = "TEC-" + (tecSheet.getLastRow() > 0 ? tecSheet.getLastRow() : 1);
          tecSheet.appendRow([tecId, sanitizeCell_(userName), sanitizeCell_(data.cedula || ""), sanitizeCell_(data.telefono || ""), data.estado || "Activo", new Date()]);
        }
      }

      var responseObj = { "result": "success", "id": userId, "rol": assignedRole, "updated": existingRowIndex !== -1, "created": existingRowIndex === -1 };
      if (existingRowIndex === -1 && (!reqToken || isInitialBootstrap)) {
        responseObj.token = createSession_({ id: userId, nombre: userName, rol: assignedRole });
      }
      return jsonOut_(responseObj);
    }

    // 7.1 Soft-delete / Toggle estado de usuario (SOLO ADMIN)
    if (data.action === 'toggle_user') {
      var auth = requireSession_(reqToken, true);
      if (!auth.ok) return jsonOut_({ result: 'error', error: auth.error, code: 401 });
      var userSheet = ss.getSheetByName('Usuarios');
      if (userSheet) {
        var rows = userSheet.getDataRange().getValues();
        for (var i = 1; i < rows.length; i++) {
          var rowId = (rows[i][0] || "").toString().trim();
          var rowName = (rows[i][1] || "").toString().trim();
          if (rowId === data.id || rowName === data.id || rowName === data.nombre) {
            var newStatus = data.estado || (rows[i][5] === "Inactivo" ? "Activo" : "Inactivo");
            userSheet.getRange(i + 1, 6).setValue(newStatus);
            if (newStatus === "Inactivo") {
              PropertiesService.getScriptProperties().setProperty('bio_revoked_at_' + rowId, String(new Date().getTime()));
            }

            var tecSheet = ss.getSheetByName('Técnicos');
            if (tecSheet) {
              var tecRows = tecSheet.getDataRange().getValues();
              for (var t = 1; t < tecRows.length; t++) {
                if ((tecRows[t][1] || "").toString().trim().toLowerCase() === rowName.toLowerCase()) {
                  tecSheet.getRange(t + 1, 5).setValue(newStatus);
                  break;
                }
              }
            }

            return jsonOut_({ "result": "success", "id": rowId, "estado": newStatus });
          }
        }
      }
      return jsonOut_({ "result": "error", "error": "Usuario no encontrado" });
    }

    // 7.2 Registrar Credencial Biométrica (WebAuthn) para el usuario autenticado
    if (data.action === 'register_biometric') {
      var auth = requireSession_(reqToken, false);
      if (!auth.ok) return jsonOut_({ result: 'error', error: auth.error, code: 401 });
      var userSheet = ss.getSheetByName('Usuarios');
      if (userSheet) {
        var rows = userSheet.getDataRange().getValues();
        for (var i = 1; i < rows.length; i++) {
          var rowId = (rows[i][0] || "").toString().trim();
          var rowName = (rows[i][1] || "").toString().trim();
          if (rowId === auth.session.userId || rowName === auth.session.nombre) {
            userSheet.getRange(i + 1, 5).setValue(data.biometria || "");
            var nowMs = new Date().getTime();
            var deviceToken = 'DEV-' + Utilities.getUuid();
            PropertiesService.getScriptProperties().setProperty('bio_dev_' + deviceToken, JSON.stringify({
              userId: rowId,
              credId: String(data.biometria || ""),
              iat: nowMs,
              exp: nowMs + (30 * 24 * 60 * 60 * 1000)
            }));
            return jsonOut_({ "result": "success", "id": rowId, "deviceToken": deviceToken });
          }
        }
      }
      return jsonOut_({ "result": "error", "error": "Usuario no encontrado" });
    }

    // 7.4 Cambiar PIN propio de usuario (verificando sesión y PIN actual en servidor)
    if (data.action === 'change_own_pin') {
      var auth = requireSession_(reqToken, false);
      if (!auth.ok) return jsonOut_({ result: 'error', error: auth.error, code: 401 });
      var currentPin = (data.currentPin || "").toString().trim();
      var newPin = (data.newPin || data.pin || "").toString().trim();
      if (!currentPin || !newPin || !/^\d{4}$/.test(newPin)) {
        return jsonOut_({ "result": "error", "error": "PIN actual y nuevo PIN de 4 dígitos requeridos" });
      }
      var userSheet = ss.getSheetByName('Usuarios');
      if (userSheet) {
        var rows = userSheet.getDataRange().getValues();
        for (var i = 1; i < rows.length; i++) {
          var rowId = (rows[i][0] || "").toString().trim();
          var rowName = (rows[i][1] || "").toString().trim();
          if (rowId === auth.session.userId || rowName === auth.session.nombre) {
            var check = verifyPin_(rows[i][2], currentPin);
            if (!check.valid) {
              return jsonOut_({ "result": "error", "error": "El PIN actual es incorrecto." });
            }
            userSheet.getRange(i + 1, 3).setNumberFormat("@").setValue(hashPin_(newPin));
            PropertiesService.getScriptProperties().setProperty('bio_revoked_at_' + rowId, String(new Date().getTime()));
            return jsonOut_({ "result": "success", "id": rowId, "updated": true });
          }
        }
      }
      return jsonOut_({ "result": "error", "error": "Usuario no encontrado" });
    }

    // 8. Por defecto: Guardar Mantenimiento en la pestaña Mantenimientos (requiere sesión)
    var authMaint = requireSession_(reqToken, false);
    if (!authMaint.ok) {
      return jsonOut_({ result: 'error', error: authMaint.error, code: 401 });
    }
    var sheet = ss.getSheetByName('Mantenimientos') || ss.getSheets()[0];

    var sheetHeaders = sheet.getRange(1, 1, 1, Math.max(sheet.getLastColumn(), 1)).getValues()[0];

    if (sheet.getLastRow() === 0 || !sheetHeaders[0]) {
      sheetHeaders = [
        "Fecha / Hora Registro", "Fecha Inspección", "N° Orden / OT", "Tipo de Mantenimiento", "Cliente / Ubicación", "Técnico Responsable",
        "Tipo de Unidad", "Subtipo / Categoría Equipo", "Marca / Modelo", "ID / Tag Equipo", "Refrigerante",
        "Evap: Gabinete Externo", "Evap: Gabinete Obs", "Evap: Filtros Aire", "Evap: Filtros Obs",
        "Evap: Serpentín Evaporador", "Evap: Serpentín Obs", "Evap: Bandeja Condensados / Biocidas", "Evap: Bandeja Obs",
        "Evap: Drenaje Obstrucciones", "Evap: Drenaje Obs", "Evap: Turbina / Fan Tangencial", "Evap: Turbina Obs",
        "Evap: Motor Vent / Rodajes", "Evap: Motor Vent Obs", "Evap: Persianas Swing / Motor paso", "Evap: Persianas Obs",
        "Evap: Conexiones Eléctricas / Termistores", "Evap: Conexiones Obs",
        "Cond: Serpentín Condensador", "Cond: Serpentín Obs", "Cond: Aletas Aluminio", "Cond: Aletas Obs",
        "Cond: Aspas Ventilador", "Cond: Aspas Obs", "Cond: Motor Vent / Rodamientos", "Cond: Motor Vent Obs",
        "Cond: Compresor (Ruido/Amortiguadores)", "Cond: Compresor Obs", "Cond: Aislamiento Térmico Tuberías", "Cond: Aislamiento Obs",
        "Cond: Fugas Refrigerante / Aceite", "Cond: Fugas Obs", "Cond: Soportes y Anclajes", "Cond: Soportes Obs",
        "Elec: Reajuste Bornes", "Elec: Bornes Obs", "Elec: Capacitores Medición", "Elec: Capacitor Comp (µF)",
        "Elec: Capacitor Vent (µF)", "Elec: Capacitores Obs", "Elec: Tarjetas PCB / Errores", "Elec: Tarjetas Obs",
        "Elec: Protecciones Eléctricas", "Elec: Protecciones Obs", "Elec: Conexión Tierra Física", "Elec: Tierra Obs",
        "Med: Voltaje (V AC)", "Med: Corriente Compresor (A)", "Med: Corriente Motor Ext (A)", "Med: Presión Baja (PSI)",
        "Med: Presión Alta (PSI)", "Med: Control Remoto Estado", "Diagnóstico y Observaciones Finales",
        "Nombre Técnico", "Firma Técnico (DataURL)", "Nombre Cliente", "Firma Cliente (DataURL)",
        "Inst: Longitud Tubería (m)", "Inst: Diámetros Tubería", "Inst: Vacío Alcanzado (Micrones)",
        "Inst: Retención Vacío (min)", "Inst: Prueba Nitrógeno", "Inst: Presión Nitrógeno",
        "Inst: Gas Adicional", "Inst: Válvulas Servicio", "Inst: Chk Evaporadora",
        "Inst: Chk Condensadora", "Inst: Chk Aislamiento", "Inst: Chk Drenaje", "Inst: Chk Electrico"
      ];
      sheet.appendRow(sheetHeaders);
      sheet.getRange(1, 1, 1, sheetHeaders.length).setFontWeight("bold").setBackground("#e2e8f0");
      sheet.setFrozenRows(1);
    } else {
      // Auto-asegurar columnas de instalación al final de la hoja activa si aún no existen
      var installHeaders = [
        "Inst: Longitud Tubería (m)", "Inst: Diámetros Tubería", "Inst: Vacío Alcanzado (Micrones)",
        "Inst: Retención Vacío (min)", "Inst: Prueba Nitrógeno", "Inst: Presión Nitrógeno",
        "Inst: Gas Adicional", "Inst: Válvulas Servicio", "Inst: Chk Evaporadora",
        "Inst: Chk Condensadora", "Inst: Chk Aislamiento", "Inst: Chk Drenaje", "Inst: Chk Electrico"
      ];
      var missingHeaders = [];
      installHeaders.forEach(function(h) {
        if (sheetHeaders.indexOf(h) === -1) {
          missingHeaders.push(h);
        }
      });
      if (missingHeaders.length > 0) {
        var startCol = sheet.getLastColumn() + 1;
        sheet.getRange(1, startCol, 1, missingHeaders.length).setValues([missingHeaders]).setFontWeight("bold").setBackground("#e2e8f0");
        sheetHeaders = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
      }
    }

    var timestamp = new Date();

    var targetRowIndex = -1;
    if (data.ot && data.ot.toString().trim() !== "") {
      var otClean = data.ot.toString().trim().toLowerCase();
      var rows = sheet.getDataRange().getValues();
      var otColIdx = sheetHeaders.indexOf("N° Orden / OT");
      if (otColIdx === -1) otColIdx = 2;
      for (var i = 1; i < rows.length; i++) {
        var existingOt = (rows[i][otColIdx] || "").toString().trim().toLowerCase();
        if (existingOt === otClean) {
          targetRowIndex = i + 1;
          break;
        }
      }
    }

    var dataMap = {
      "Fecha / Hora Registro": timestamp,
      "Fecha Inspección": data.fecha || "",
      "N° Orden / OT": data.ot || "",
      "Tipo de Mantenimiento": data.tipoMantenimiento || "Preventivo",
      "Cliente / Ubicación": data.cliente || "",
      "Técnico Responsable": data.tecnico || "",
      "Tipo de Unidad": data.tipoUnidad || "",
      "Subtipo / Categoría Equipo": data.subtipoEquipo || "",
      "Marca / Modelo": data.marcaModelo || "",
      "ID / Tag Equipo": data.idTag || "",
      "Refrigerante": data.refrigerante || "",
      "Evap: Gabinete Externo": data.evap_gabinete || "",
      "Evap: Gabinete Obs": data.evap_gabinete_obs || "",
      "Evap: Filtros Aire": data.evap_filtros || "",
      "Evap: Filtros Obs": data.evap_filtros_obs || "",
      "Evap: Serpentín Evaporador": data.evap_serpentin || "",
      "Evap: Serpentín Obs": data.evap_serpentin_obs || "",
      "Evap: Bandeja Condensados / Biocidas": data.evap_bandeja || "",
      "Evap: Bandeja Obs": data.evap_bandeja_obs || "",
      "Evap: Drenaje Obstrucciones": data.evap_drenaje || "",
      "Evap: Drenaje Obs": data.evap_drenaje_obs || "",
      "Evap: Turbina / Fan Tangencial": data.evap_turbina || "",
      "Evap: Turbina Obs": data.evap_turbina_obs || "",
      "Evap: Motor Vent / Rodajes": data.evap_motor || "",
      "Evap: Motor Vent Obs": data.evap_motor_obs || "",
      "Evap: Persianas Swing / Motor paso": data.evap_persianas || "",
      "Evap: Persianas Obs": data.evap_persianas_obs || "",
      "Evap: Conexiones Eléctricas / Termistores": data.evap_conexiones || "",
      "Evap: Conexiones Obs": data.evap_conexiones_obs || "",
      "Cond: Serpentín Condensador": data.cond_serpentin || "",
      "Cond: Serpentín Obs": data.cond_serpentin_obs || "",
      "Cond: Aletas Aluminio": data.cond_aletas || "",
      "Cond: Aletas Obs": data.cond_aletas_obs || "",
      "Cond: Aspas Ventilador": data.cond_aspas || "",
      "Cond: Aspas Obs": data.cond_aspas_obs || "",
      "Cond: Motor Vent / Rodamientos": data.cond_motor || "",
      "Cond: Motor Vent Obs": data.cond_motor_obs || "",
      "Cond: Compresor (Ruido/Amortiguadores)": data.cond_compresor || "",
      "Cond: Compresor Obs": data.cond_compresor_obs || "",
      "Cond: Aislamiento Térmico Tuberías": data.cond_aislamiento || "",
      "Cond: Aislamiento Obs": data.cond_aislamiento_obs || "",
      "Cond: Fugas Refrigerante / Aceite": data.cond_fugas || "",
      "Cond: Fugas Obs": data.cond_fugas_obs || "",
      "Cond: Soportes y Anclajes": data.cond_soportes || "",
      "Cond: Soportes Obs": data.cond_soportes_obs || "",
      "Elec: Reajuste Bornes": data.elec_bornes || "",
      "Elec: Bornes Obs": data.elec_bornes_obs || "",
      "Elec: Capacitores Medición": data.elec_capacitores || "",
      "Elec: Capacitor Comp (µF)": data.elec_cap_comp || "",
      "Elec: Capacitor Vent (µF)": data.elec_cap_vent || "",
      "Elec: Capacitores Obs": data.elec_capacitores_obs || "",
      "Elec: Tarjetas PCB / Errores": data.elec_tarjetas || "",
      "Elec: Tarjetas Obs": data.elec_tarjetas_obs || "",
      "Elec: Protecciones Eléctricas": data.elec_protecciones || "",
      "Elec: Protecciones Obs": data.elec_protecciones_obs || "",
      "Elec: Conexión Tierra Física": data.elec_tierra || "",
      "Elec: Tierra Obs": data.elec_tierra_obs || "",
      "Med: Voltaje (V AC)": data.med_voltaje || "",
      "Med: Corriente Compresor (A)": data.med_corriente_comp || "",
      "Med: Corriente Motor Ext (A)": data.med_corriente_vent || "",
      "Med: Presión Baja (PSI)": data.med_presion_baja || "",
      "Med: Presión Alta (PSI)": data.med_presion_alta || "",
      "Med: Control Remoto Estado": data.med_control_remoto || "",
      "Diagnóstico y Observaciones Finales": data.observaciones_finales || "",
      "Nombre Técnico": data.nombre_tecnico_firma || "",
      "Firma Técnico (DataURL)": data.firma_tecnico || "",
      "Nombre Cliente": data.nombre_cliente_firma || "",
      "Firma Cliente (DataURL)": data.firma_cliente || "",
      "Inst: Longitud Tubería (m)": data["Inst: Longitud Tubería (m)"] || data.inst_longitud_tuberia || "",
      "Inst: Diámetros Tubería": data["Inst: Diámetros Tubería"] || data.inst_diametros || "",
      "Inst: Vacío Alcanzado (Micrones)": data["Inst: Vacío Alcanzado (Micrones)"] || data.inst_vacio_micrones || "",
      "Inst: Retención Vacío (min)": data["Inst: Retención Vacío (min)"] || data.inst_tiempo_vacio || "",
      "Inst: Prueba Nitrógeno": data["Inst: Prueba Nitrógeno"] || data.inst_prueba_nitrogeno || "",
      "Inst: Presión Nitrógeno": data["Inst: Presión Nitrógeno"] || data.inst_presion_nitrogeno || "",
      "Inst: Gas Adicional": data["Inst: Gas Adicional"] || data.inst_carga_adicional || "",
      "Inst: Válvulas Servicio": data["Inst: Válvulas Servicio"] || data.inst_valvulas_servicio || "",
      "Inst: Chk Evaporadora": data["Inst: Chk Evaporadora"] || data.inst_chk_evap || "",
      "Inst: Chk Condensadora": data["Inst: Chk Condensadora"] || data.inst_chk_cond || "",
      "Inst: Chk Aislamiento": data["Inst: Chk Aislamiento"] || data.inst_chk_aislamiento || "",
      "Inst: Chk Drenaje": data["Inst: Chk Drenaje"] || data.inst_chk_drenaje || "",
      "Inst: Chk Electrico": data["Inst: Chk Electrico"] || data.inst_chk_electrico || ""
    };

    var row = sheetHeaders.map(function(h) {
      var v = dataMap[h] !== undefined ? dataMap[h] : "";
      return sanitizeCell_(v);
    });

    if (targetRowIndex !== -1) {
      sheet.getRange(targetRowIndex, 1, 1, row.length).setValues([row]);
      return jsonOut_({ "result": "success", "updatedRow": targetRowIndex });
    } else {
      sheet.appendRow(row);
      return jsonOut_({ "result": "success", "row": sheet.getLastRow() });
    }
  } catch (err) {
    return jsonOut_({ "result": "error", "error": err.toString() });
  } finally {
    lock.releaseLock();
  }
}

function doGet(e) {
  try {
    var action = (e && e.parameter && e.parameter.action) || 'mantenimientos';
    var token = (e && e.parameter && (e.parameter.token || e.parameter.sessionToken)) || '';
    var ss = SpreadsheetApp.getActiveSpreadsheet();

    if (action === 'verify_session') {
      var s = getSession_(token);
      if (!s) return jsonOut_({ valid: false });
      return jsonOut_({ valid: true, user: { id: s.userId, nombre: s.nombre, rol: s.rol } });
    }

    // Lista pública segura para selector de login (NUNCA expone PIN ni CredID completo)
    if (action === 'usuarios') {
      var sheet = ss.getSheetByName('Usuarios') || ss.insertSheet('Usuarios');
      initUserSheetIfNeeded(sheet);
      var rows = sheet.getDataRange().getValues();
      if (rows.length < 2) return jsonOut_([]);
      var safeUsers = [];
      for (var i = 1; i < rows.length; i++) {
        var r = rows[i];
        var uName = String(r[1] || '').trim();
        if (!uName) continue;
        safeUsers.push({
          "ID": r[0] || '',
          "Nombre Usuario": uName,
          "Rol": r[3] || 'Técnico',
          "Estado": r[5] || 'Activo',
          "hasBiometria": String(r[4] || '').trim() !== ''
        });
      }
      return jsonOut_(safeUsers);
    }

    // Todas las demás consultas requieren sesión válida
    var auth = requireSession_(token, false);
    if (!auth.ok) {
      return jsonOut_({ error: auth.error, code: 401 });
    }

    if (action === 'clientes') {
      var sheet = ss.getSheetByName('Clientes') || ss.insertSheet('Clientes');
      initClientSheetIfNeeded(sheet);
      return getSheetJson(sheet);
    }
    if (action === 'tecnicos') {
      var sheet = ss.getSheetByName('Técnicos') || ss.insertSheet('Técnicos');
      return getSheetJson(sheet);
    }
    if (action === 'equipos') {
      var sheet = ss.getSheetByName('Catálogo de Equipos') || ss.insertSheet('Catálogo de Equipos');
      initEquipmentSheetIfNeeded(sheet);
      return getSheetJson(sheet);
    }

    // Por defecto: mantenimientos (con aislamiento por técnico en el servidor)
    var sheet = ss.getSheetByName('Mantenimientos') || ss.getSheets()[0];
    if (isAdminRole_(auth.session.rol)) {
      return getSheetJson(sheet);
    }
    var rowsM = sheet.getDataRange().getValues();
    if (rowsM.length < 2) return jsonOut_([]);
    var headersM = rowsM[0];
    var tecCol = headersM.indexOf('Técnico Responsable');
    var tecFirmaCol = headersM.indexOf('Nombre Técnico');
    var filteredData = [];
    for (var m = 1; m < rowsM.length; m++) {
      var rM = rowsM[m];
      var tecVal = (tecCol !== -1 ? rM[tecCol] : '') || (tecFirmaCol !== -1 ? rM[tecFirmaCol] : '');
      if (!matchName_(tecVal, auth.session.nombre)) continue;
      var objM = {};
      for (var c = 0; c < headersM.length; c++) {
        objM[headersM[c] || ('col_' + c)] = rM[c];
      }
      filteredData.push(objM);
    }
    return jsonOut_(filteredData);

  } catch (err) {
    return jsonOut_({ error: err.toString() });
  }
}

function initClientSheetIfNeeded(sheet) {
  if (sheet.getLastRow() === 0) {
    sheet.appendRow(["ID", "Nombre / Empresa", "Ubicación / Dirección", "Teléfono", "Correo", "Estado", "Fecha Registro", "Creador_ID"]);
    sheet.getRange(1, 1, 1, 8).setFontWeight("bold").setBackground("#e2e8f0");
    sheet.setFrozenRows(1);
  } else {
    // Si la hoja ya existe, aseguramos que la celda H1 (columna 8) tenga "Creador_ID"
    var valH1 = sheet.getRange(1, 8).getValue();
    if (!valH1 || valH1.toString().trim() === "") {
      sheet.getRange(1, 8).setValue("Creador_ID").setFontWeight("bold").setBackground("#e2e8f0");
    }
  }
}

function initEquipmentSheetIfNeeded(sheet) {
  if (sheet.getLastRow() === 0) {
    sheet.appendRow(["ID", "Nombre Categoría", "Descripción / Ejemplo", "Estado", "Fecha Registro", "Creador"]);
    sheet.getRange(1, 1, 1, 6).setFontWeight("bold").setBackground("#e2e8f0");
    sheet.setFrozenRows(1);
    
    // Categorías iniciales por defecto
    var defaults = [
      ["EQ-01", "Electrodoméstico Doméstico", "Refrigeradora, Nevera, Lavadora", "Activo", new Date(), "Sistema"],
      ["EQ-02", "Vitrina Comercial", "Exhibidor comercial refrigerado", "Activo", new Date(), "Sistema"],
      ["EQ-03", "Cámara de Congelación", "Cámara fría / Walk-in freezer", "Activo", new Date(), "Sistema"],
      ["EQ-04", "Máquina de Hielo", "Fabricador de hielo industrial", "Activo", new Date(), "Sistema"],
      ["EQ-05", "Enfriador de Botellas", "Beverage cooler", "Activo", new Date(), "Sistema"],
      ["EQ-06", "Chiller Especial / Industrial", "Chiller de proceso industrial", "Activo", new Date(), "Sistema"]
    ];
    defaults.forEach(function(r) { sheet.appendRow(r); });
  } else {
    // Reparar celda F1 si está vacía
    var valF1 = sheet.getRange(1, 6).getValue();
    if (!valF1 || valF1.toString().trim() === "") {
      sheet.getRange(1, 6).setValue("Creador").setFontWeight("bold").setBackground("#e2e8f0");
    }
  }
}

function initUserSheetIfNeeded(sheet) {
  if (sheet.getLastRow() === 0) {
    sheet.appendRow(["ID", "Nombre Usuario", "PIN", "Rol", "Biometria_CredID", "Estado", "Fecha Registro"]);
    sheet.getRange(1, 1, 1, 7).setFontWeight("bold").setBackground("#e2e8f0");
    sheet.setFrozenRows(1);
  }
}

function initTechnicianSheetIfNeeded(sheet) {
  if (sheet.getLastRow() === 0) {
    sheet.appendRow(["ID", "Nombre del Técnico", "Cédula / ID", "Teléfono", "Estado", "Fecha Registro"]);
    sheet.getRange(1, 1, 1, 6).setFontWeight("bold").setBackground("#e2e8f0");
    sheet.setFrozenRows(1);
  }
}

function getSheetJson(sheet) {
  var rows = sheet.getDataRange().getValues();
  if (rows.length < 2) return ContentService.createTextOutput(JSON.stringify([])).setMimeType(ContentService.MimeType.JSON);
  var headers = rows[0];

  // Parchear clave vacía en F1 de Catálogo de Equipos y Clientes si aplica
  if (sheet.getName() === 'Catálogo de Equipos' && headers.length >= 6 && (!headers[5] || headers[5].toString().trim() === "")) {
    headers[5] = "Creador";
  }
  if (sheet.getName() === 'Clientes' && headers.length >= 8 && (!headers[7] || headers[7].toString().trim() === "")) {
    headers[7] = "Creador_ID";
  }

  var data = [];
  for (var i = 1; i < rows.length; i++) {
    var row = rows[i];
    var hasContent = false;
    for (var k = 0; k < row.length; k++) {
      if ((row[k] || "").toString().trim() !== "") {
        hasContent = true;
        break;
      }
    }
    if (!hasContent) continue;

    var obj = {};
    for (var j = 0; j < headers.length; j++) {
      var headerName = headers[j] || (j === 5 && sheet.getName() === 'Catálogo de Equipos' ? 'Creador' : 'col_' + j);
      obj[headerName] = row[j];
    }
    data.push(obj);
  }
  return ContentService.createTextOutput(JSON.stringify(data)).setMimeType(ContentService.MimeType.JSON);
}

/**
 * Función de 1-Clic para normalizar encabezados de Fila 1 en la hoja Mantenimientos
 * y corregir cualquier desfasaje de columnas histórico.
 */
function realignHeadersAndFixRows() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName('Mantenimientos') || ss.getSheets()[0];
  var STANDARD_HEADERS = [
    "Fecha / Hora Registro", "Fecha Inspección", "N° Orden / OT", "Tipo de Mantenimiento", "Cliente / Ubicación", "Técnico Responsable",
    "Tipo de Unidad", "Subtipo / Categoría Equipo", "Marca / Modelo", "ID / Tag Equipo", "Refrigerante",
    "Evap: Gabinete Externo", "Evap: Gabinete Obs", "Evap: Filtros Aire", "Evap: Filtros Obs",
    "Evap: Serpentín Evaporador", "Evap: Serpentín Obs", "Evap: Bandeja Condensados / Biocidas", "Evap: Bandeja Obs",
    "Evap: Drenaje Obstrucciones", "Evap: Drenaje Obs", "Evap: Turbina / Fan Tangencial", "Evap: Turbina Obs",
    "Evap: Motor Vent / Rodajes", "Evap: Motor Vent Obs", "Evap: Persianas Swing / Motor paso", "Evap: Persianas Obs",
    "Evap: Conexiones Eléctricas / Termistores", "Evap: Conexiones Obs",
    "Cond: Serpentín Condensador", "Cond: Serpentín Obs", "Cond: Aletas Aluminio", "Cond: Aletas Obs",
    "Cond: Aspas Ventilador", "Cond: Aspas Obs", "Cond: Motor Vent / Rodamientos", "Cond: Motor Vent Obs",
    "Cond: Compresor (Ruido/Amortiguadores)", "Cond: Compresor Obs", "Cond: Aislamiento Térmico Tuberías", "Cond: Aislamiento Obs",
    "Cond: Fugas Refrigerante / Aceite", "Cond: Fugas Obs", "Cond: Soportes y Anclajes", "Cond: Soportes Obs",
    "Elec: Reajuste Bornes", "Elec: Bornes Obs", "Elec: Capacitores Medición", "Elec: Capacitor Comp (µF)",
    "Elec: Capacitor Vent (µF)", "Elec: Capacitores Obs", "Elec: Tarjetas PCB / Errores", "Elec: Tarjetas Obs",
    "Elec: Protecciones Eléctricas", "Elec: Protecciones Obs", "Elec: Conexión Tierra Física", "Elec: Tierra Obs",
    "Med: Voltaje (V AC)", "Med: Corriente Compresor (A)", "Med: Corriente Motor Ext (A)", "Med: Presión Baja (PSI)",
    "Med: Presión Alta (PSI)", "Med: Control Remoto Estado", "Diagnóstico y Observaciones Finales",
    "Nombre Técnico", "Firma Técnico (DataURL)", "Nombre Cliente", "Firma Cliente (DataURL)"
  ];

  sheet.getRange(1, 1, 1, STANDARD_HEADERS.length).setValues([STANDARD_HEADERS]).setFontWeight("bold").setBackground("#e2e8f0");
  sheet.setFrozenRows(1);
}

/**
 * Función de 1-Clic para sincronizar todos los usuarios con rol "Técnico" hacia la pestaña "Técnicos"
 */
function syncAllUsersWithTechnicians() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var userSheet = ss.getSheetByName('Usuarios');
  var tecSheet = ss.getSheetByName('Técnicos') || ss.insertSheet('Técnicos');
  initTechnicianSheetIfNeeded(tecSheet);

  if (!userSheet) return;

  var userRows = userSheet.getDataRange().getValues();
  var tecRows = tecSheet.getDataRange().getValues();

  var existingNames = new Set();
  for (var t = 1; t < tecRows.length; t++) {
    var name = (tecRows[t][1] || "").toString().trim().toLowerCase();
    if (name) existingNames.add(name);
  }

  for (var u = 1; u < userRows.length; u++) {
    var rol = (userRows[u][3] || "").toString().trim().toLowerCase();
    var nombre = (userRows[u][1] || "").toString().trim();
    var estado = (userRows[u][5] || "Activo").toString().trim();

    if (rol.indexOf('tec') !== -1 && nombre && !existingNames.has(nombre.toLowerCase())) {
      var tecId = "TEC-" + (tecSheet.getLastRow() > 0 ? tecSheet.getLastRow() : 1);
      tecSheet.appendRow([tecId, nombre, "", "", estado, new Date()]);
      existingNames.add(nombre.toLowerCase());
    }
  }
}
