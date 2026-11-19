/**
 * HezurAdar — exporta pedidos de placa/púa personalizada a Google Drive.
 *
 * Se publica como aplicación web de Apps Script ("Ejecutar como: yo",
 * "Acceso: cualquier usuario"). La web solo le manda el ID del documento de
 * Firestore; el script lee el pedido con tu cuenta (no con los datos que llegan
 * en la petición), así nadie puede subir archivos arbitrarios a tu Drive.
 *
 * Estructura que crea dentro de la carpeta compartida:
 *   <Nombre del cliente>/<Código del pedido>/
 *     <código>-diseno.jpg        diseño ajustado que se genera al cerrar el pedido
 *     <archivo del cliente>      PDF/DXF original subido por el cliente
 *     <código>-nota-pedido.pdf   nota del pedido
 *
 * Si se vuelve a exportar el mismo pedido (p.ej. tras presupuestarlo), los
 * archivos con el mismo nombre se mandan a la papelera y se crean de nuevo.
 *
 * La primera vez que se exporta un pedido se manda un aviso a NOTIFY_EMAIL con
 * la nota en PDF, el diseño y el enlace a la carpeta (las reexportaciones no avisan).
 * Instrucciones de instalación: README.md, sección 7.
 */

const ROOT_FOLDER_ID = "1MML8aSlkTRKsJQjeQ8ukaGbSN1J_O_e4";
const FIREBASE_PROJECT_ID = "hezuradar-web";
const NOTIFY_EMAIL = "hezuradar@gmail.com";
const DESIGN_KINDS = {
  "placa-personalizada": "Placa personalizada",
  "pua-personalizada": "Púa personalizada",
};

// Email de confirmación al cliente. Se envía desde aquí (y no desde EmailJS en el
// navegador) para que el contenido salga siempre del pedido guardado en Firestore y
// nadie pueda usar la cuenta para mandar correos con un texto o destinatario propios.
// - action "confirmCustomer": la cesta, justo después de crear el pedido, con un
//   token de reCAPTCHA que se valida con Google. Solo una vez por pedido y solo
//   durante los primeros minutos desde que se creó.
// - action "resendCustomer": el botón "Reenviar email" del panel, con el ID token
//   de Firebase del administrador.
// La clave secreta de reCAPTCHA va en Configuración del proyecto → Propiedades del
// script → RECAPTCHA_SECRET (nunca en este archivo, que se publica en GitHub).
const FIREBASE_API_KEY = "AIzaSyDHdD-PcTQtaJhbGPegd7aW6ZWiI_EPFuQ"; // clave pública, la misma de assets/js/firebase-config.js
const ADMIN_EMAILS = ["hezuradar@gmail.com", "iotegi@gmail.com"];
const ADMIN_UIDS = ["r6e866zfOcVwU1U62F6bXPa76XB3"]; // cuenta hezuradar@gmail.com en Firebase Auth
const SITE_HOSTNAMES = ["hezuradar.com", "www.hezuradar.com"];
const CONFIRM_WINDOW_MINUTES = 30;

// Topes diarios de lo que se puede disparar sin sesión de administrador (exportaciones
// a Drive desde los diseñadores y confirmaciones al cliente desde la cesta). Gmail
// personal permite ~100 correos al día: así un bucle de pedidos falsos no puede
// agotarlos ni llenar Drive, y siempre queda margen para los avisos reales.
// notify: aviso al negocio de cada pedido de la cesta; contact: formulario de contacto.
const DAILY_LIMITS = { export: 25, confirm: 40, confirmPerRecipient: 3, notify: 30, contact: 10 };
const EMAIL_RE = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;

function doPost(e) {
  try {
    const body = JSON.parse((e && e.postData && e.postData.contents) || "{}");
    if (body.action === "contact") return json_({ ok: true, ...sendContact_(body) });
    const orderId = String(body.orderId || "");
    if (!/^[A-Za-z0-9]{10,40}$/.test(orderId)) throw publicErr_("ID de pedido no válido.");
    if (body.action === "notifyOrder") return json_({ ok: true, ...notifyOrder_(orderId) });
    if (body.action === "confirmCustomer") return json_({ ok: true, ...confirmCustomer_(orderId, String(body.captchaToken || "")) });
    if (body.action === "resendCustomer") return json_({ ok: true, ...resendCustomer_(orderId, String(body.idToken || "")) });
    // Con sesión de administrador ("Enviar a cortar") se puede reexportar siempre.
    // Sin ella (la página del cliente) solo la primera vez y con el pedido recién
    // creado, y sin devolver el enlace a la carpeta: así nadie puede usar un ID de
    // pedido para regenerar archivos en Drive una y otra vez.
    // Las comprobaciones van ANTES de coger el bloqueo: si no, peticiones con tokens o
    // IDs basura podrían tenerlo ocupado y retrasar los pedidos reales.
    const isAdminCall = !!body.idToken;
    if (isAdminCall) verifyAdmin_(String(body.idToken));
    else {
      const pre = getOrder_(orderId);
      if (pre.driveExportedAt) return json_({ ok: true, exported: false, reason: "ya exportado" });
      checkRecent_(pre);
    }
    // El cliente (al cerrar el pedido) y el admin ("Enviar a cortar") pueden
    // lanzarlo a la vez: el bloqueo evita crear carpetas duplicadas.
    const lock = LockService.getScriptLock();
    lock.waitLock(15000);
    try {
      if (isAdminCall) return json_({ ok: true, ...exportOrder_(orderId) });
      const o = getOrder_(orderId);
      if (o.driveExportedAt) return json_({ ok: true, exported: false, reason: "ya exportado" });
      try {
        takeDailyQuota_("export");
        const result = exportOrder_(orderId, o);
        return json_({ ok: true, exported: true, warning: result.warning });
      } catch (err) {
        // Sin esto, el pedido de diseño quedaría sin carpeta ni aviso y sin rastro: el panel
        // muestra exportError para que el admin lo envíe a cortar a mano.
        patchOrder_(orderId, { exportError: String((err && err.message) || err).slice(0, 300) });
        throw err;
      }
    } finally {
      lock.releaseLock();
    }
  } catch (err) {
    console.error(err);
    return json_({ ok: false, error: publicError_(err) });
  }
}

// Los errores internos (respuestas de Firestore, rutas del proyecto) se quedan en el
// registro del script; al navegador solo le llega un mensaje genérico.
function publicError_(err) {
  const msg = String((err && err.message) || err);
  return err && err.isPublic ? msg : "No se ha podido completar la operación. Inténtalo más tarde.";
}

function publicErr_(msg) {
  const e = new Error(msg);
  e.isPublic = true;
  return e;
}

// Cuenta por día (hora de Madrid) en las propiedades del script; se llama con el
// bloqueo del script cogido, así que no hay carreras entre peticiones.
function takeDailyQuota_(kind, limit) {
  const props = PropertiesService.getScriptProperties();
  const day = Utilities.formatDate(new Date(), "Europe/Madrid", "yyyy-MM-dd");
  const key = "quota_" + kind + "_" + day;
  const used = Number(props.getProperty(key) || 0);
  const max = limit || DAILY_LIMITS[kind];
  if (used >= max) throw publicErr_("Se ha alcanzado el límite diario de esta acción. Escríbenos por WhatsApp.");
  props.setProperty(key, String(used + 1));
  // Limpieza de contadores de días anteriores.
  props.getKeys().forEach((k) => {
    if (k.indexOf("quota_") === 0 && k.slice(-10) < day) props.deleteProperty(k);
  });
}

function doGet() {
  return json_({ ok: true, service: "hezuradar-drive-export" });
}

// Ejecútala una vez desde el editor (▶ Ejecutar) al instalarlo: pide los permisos
// y comprueba que la cuenta llega a la carpeta de Drive y a los pedidos de Firestore.
function probarConexion() {
  const folder = DriveApp.getFolderById(ROOT_FOLDER_ID);
  console.log("✅ Drive: carpeta \"" + folder.getName() + "\" accesible.");
  const url = `https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT_ID}/databases/(default)/documents/orders?pageSize=1&mask.fieldPaths=orderCode`;
  const res = UrlFetchApp.fetch(url, { headers: firestoreHeaders_(), muteHttpExceptions: true });
  if (res.getResponseCode() !== 200) {
    throw new Error("❌ Firestore respondió " + res.getResponseCode() + ": " + res.getContentText());
  }
  console.log("✅ Firestore: pedidos accesibles.");
}

// Ejecútala desde el editor (▶ Ejecutar) para ver cómo le llega al cliente la
// confirmación: manda la del último pedido a NOTIFY_EMAIL, no al cliente.
// probarEmailClienteIngles hace lo mismo pero como si el cliente hubiera comprado en inglés.
function probarEmailCliente() {
  probarEmailCliente_(null);
}
function probarEmailClienteIngles() {
  probarEmailCliente_("en");
}
function probarEmailCliente_(forceLang) {
  const url = `https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT_ID}/databases/(default)/documents/orders?pageSize=1&orderBy=createdAt%20desc`;
  const res = UrlFetchApp.fetch(url, { headers: firestoreHeaders_(), muteHttpExceptions: true });
  if (res.getResponseCode() !== 200) {
    throw new Error("❌ Firestore respondió " + res.getResponseCode() + ": " + res.getContentText());
  }
  const doc = (JSON.parse(res.getContentText()).documents || [])[0];
  if (!doc) throw new Error("❌ No hay pedidos.");
  const o = decodeFields_(doc.fields || {});
  if (forceLang) o.lang = forceLang;
  MailApp.sendEmail({
    to: NOTIFY_EMAIL,
    subject: "[PRUEBA] " + customerEmailSubject_(o),
    htmlBody: customerEmailHtml_(o),
    name: "HezurAdar",
  });
  console.log("✅ Enviada a " + NOTIFY_EMAIL + " la confirmación del pedido " + o.orderCode + ".");
}

// Diseños del pedido: los del personalizador llevan uno (kind/material/design) y los
// pedidos agrupados desde el panel pueden llevar varios en designs[].
function orderDesigns_(o) {
  if (Array.isArray(o.designs)) return o.designs;
  if (!DESIGN_KINDS[o.kind]) return [];
  return [{ kind: o.kind, orderCode: o.orderCode, material: o.material, qty: qty_(o), design: o.design || {} }];
}

function designsLabel_(designs) {
  return designs.length > 1 ? "Varios diseños" : DESIGN_KINDS[designs[0].kind] || "Diseño personalizado";
}

function exportOrder_(orderId, order) {
  const o = order || getOrder_(orderId);
  const designs = orderDesigns_(o);
  if (!designs.length) throw publicErr_("Solo se exportan pedidos de placa o púa personalizada.");
  const c = o.customer || {};
  const code = safeName_(o.orderCode || orderId);

  // Si el pedido ya se exportó, se reutiliza su carpeta. Las nuevas llevan el principio
  // del ID de Firestore (aleatorio): nombre y código los escribe el cliente, y con solo
  // eso otro pedido podría caer en la carpeta de un cliente real y sustituir sus archivos.
  const orderFolder =
    folderFromUrl_(o.driveFolderUrl) ||
    getOrCreateFolder_(
      getOrCreateFolder_(DriveApp.getFolderById(ROOT_FOLDER_ID), safeName_(c.name) || "Sin nombre"),
      code + " · " + orderId.slice(0, 8)
    );

  // Con varios diseños, cada archivo lleva delante el código de su pedido de origen.
  const files = [];
  const designJpgs = [];
  let fileMissing = false;
  designs.forEach((ds) => {
    const d = ds.design || {};
    const prefix = designs.length > 1 ? safeName_(ds.orderCode) || code : code;
    if (isImageDataUrl_(d.snapshot)) {
      const jpg = dataUrlToBlob_(d.snapshot, "image/jpeg", prefix + "-diseno.jpg");
      designJpgs.push(jpg);
      files.push(putFile_(orderFolder, jpg));
    }
    if (d.fileData && String(d.fileData).indexOf("data:") === 0) {
      const base = safeClientFileName_(d.fileName);
      const name = designs.length > 1 || !d.fileName ? prefix + "-" + base : base;
      files.push(putFile_(orderFolder, dataUrlToBlob_(d.fileData, safeMime_(base), name)));
    } else if (d.fileTooLargeToEmbed) {
      fileMissing = true;
    }
  });
  const pdf = HtmlService.createHtmlOutput(noteHtml_(o, orderId, designs))
    .getBlob()
    .getAs("application/pdf")
    .setName(code + "-nota-pedido.pdf");
  files.push(putFile_(orderFolder, pdf));

  const folderUrl = orderFolder.getUrl();
  // driveExportedAt se lee antes de marcarlo: así solo avisa la primera exportación,
  // aunque el cliente y el admin la lancen a la vez (el bloqueo de doPost las ordena).
  const isNew = !o.driveExportedAt;
  const saved = markExported_(orderId, folderUrl);
  let warning = saved ? "" : "No se pudo guardar el enlace de la carpeta en el pedido.";
  if (isNew) {
    try {
      notifyNewOrder_(o, code, folderUrl, designs, [pdf, ...designJpgs]);
      patchOrder_(orderId, { notifiedAt: new Date().toISOString() });
    } catch (err) {
      // Los archivos ya están en Drive: el fallo del correo queda anotado en el pedido
      // (notifyError) para que el panel lo muestre, en vez de perderse en el registro.
      console.error("No se pudo enviar el aviso por email: " + err);
      patchOrder_(orderId, { notifyError: String((err && err.message) || err).slice(0, 300) });
      warning = (warning ? warning + " " : "") + "No se pudo enviar el aviso por email.";
    }
  }
  return { folderUrl, files, fileMissing, warning };
}

function folderFromUrl_(url) {
  const m = /\/folders\/([A-Za-z0-9_-]+)/.exec(String(url || ""));
  if (!m) return null;
  try {
    return DriveApp.getFolderById(m[1]);
  } catch (e) {
    return null;
  }
}

/* ---------------- Aviso por email ---------------- */

function notifyNewOrder_(o, code, folderUrl, designs, attachments) {
  const c = o.customer || {};
  const notes = (o.shipping && o.shipping.notes) || "";
  const pieces = designs
    .map((ds) => `Material: ${esc_((ds.material && ds.material.label) || "-")} · Cantidad: ${esc_(ds.qty || 1)}`)
    .join("<br>");
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;color:#222;font-size:14px">
    <p><b>Nuevo pedido (${esc_(designsLabel_(designs).toLowerCase())}): ${esc_(code)}</b></p>
    <p>${pieces}</p>
    <p><b>${esc_(c.name || "-")}</b>${c.phone ? "<br>Tel: " + esc_(c.phone) : ""}${c.email ? "<br>Email: " + esc_(c.email) : ""}</p>
    ${notes ? `<p><b>Nota del cliente:</b><br>${esc_(notes).replace(/\n/g, "<br>")}</p>` : ""}
    <p><a href="${folderUrl}">📁 Abrir la carpeta del pedido en Drive</a></p>
  </div>`;
  MailApp.sendEmail({
    to: NOTIFY_EMAIL,
    subject: `Nuevo pedido ${code} · ${designsLabel_(designs)} · ${c.name || "sin nombre"}`,
    htmlBody: html,
    attachments,
    replyTo: c.email || undefined,
  });
}

/* ---------------- Aviso al negocio de los pedidos de la cesta ---------------- */

// Antes lo mandaba EmailJS desde el navegador del cliente, con una clave pública que
// cualquiera podía usar para mandar a NOTIFY_EMAIL correos con el texto que quisiera.
// Ahora la cesta solo manda el ID y el correo sale del pedido guardado en Firestore:
// una vez por pedido, solo en los primeros minutos y con tope diario. Los pedidos de
// diseño avisan al exportarse a Drive (notifyNewOrder_).
function notifyOrder_(orderId) {
  const pre = getOrder_(orderId);
  if (pre.notifiedAt) return { sent: false, reason: "ya avisado" };
  if (orderDesigns_(pre).length) return { sent: false, reason: "pedido de diseño" };
  checkRecent_(pre);
  try {
    const lock = LockService.getScriptLock();
    lock.waitLock(15000);
    try {
      const o = getOrder_(orderId);
      if (o.notifiedAt) return { sent: false, reason: "ya avisado" };
      takeDailyQuota_("notify");
      MailApp.sendEmail({
        to: NOTIFY_EMAIL,
        subject: `Nuevo pedido ${plain_(o.orderCode, 40)} · ${plain_((o.customer || {}).name, 60) || "sin nombre"}`,
        htmlBody: ownerOrderEmailHtml_(o),
        name: "HezurAdar",
        replyTo: EMAIL_RE.test(String((o.customer || {}).email || "")) ? o.customer.email : undefined,
      });
      patchOrder_(orderId, { notifiedAt: new Date().toISOString() }, ["notifyError"]);
    } finally {
      lock.releaseLock();
    }
  } catch (err) {
    // Queda en el pedido para que el panel avise de que no llegó el correo.
    patchOrder_(orderId, { notifyError: String((err && err.message) || err).slice(0, 300) });
    throw err;
  }
  return { sent: true };
}

// Mismo diseño que tenía la plantilla de EmailJS. Los textos libres pasan por plain_ (sin
// enlaces): cualquiera puede crear un pedido, y el aviso no debe servir para colarte phishing.
function ownerOrderEmailHtml_(o) {
  const c = o.customer || {};
  const s = o.shipping || {};
  const T = EMAIL_TEXTS.es;
  const items = Array.isArray(o.items) ? o.items : [];
  const subtotal = Number(o.subtotal) || 0;
  const shipping = Number(o.shippingCost) || 0;
  const total = typeof o.total === "number" ? o.total : subtotal + shipping;
  const fee = paypalFee_(o);
  const howTo = paymentHowTo_(o, T);
  const email = EMAIL_RE.test(String(c.email || "")) ? String(c.email) : "";
  const td = "padding:4px 0;color:#33424c;font-size:13px";
  const row = (label, value) => `<tr><td style="padding:2px 0"><b>${label}</b></td><td style="padding:2px 0;text-align:right">${value}</td></tr>`;
  const rows = items
    .map(
      (it) => `<tr>
        ${itemThumbCell_(it)}
        <td style="padding:10px 0;border-bottom:1px solid #e1e8ed;color:#1c2b36;font-size:14px">${esc_(plain_(it.title, 200))}
          ${it.discountPercent ? `<span style="color:#6c7d89;font-size:12px"> (-${esc_(Number(it.discountPercent) || 0)}%)</span>` : ""}
          <div style="color:#6c7d89;font-size:12px">${esc_(Number(it.qty) || 0)} × ${esc_(eur_(it.price))}</div></td>
        <td style="padding:10px 0;border-bottom:1px solid #e1e8ed;color:#1c2b36;font-size:14px;text-align:right;white-space:nowrap">${esc_(eur_((Number(it.price) || 0) * (Number(it.qty) || 0)))}</td>
      </tr>`
    )
    .join("");
  const notes = plain_(s.notes, 1000);
  return `<div style="font-family:Arial,Helvetica,sans-serif;max-width:560px;margin:0 auto;background:#ffffff;border:1px solid #e1e8ed;border-radius:12px;overflow:hidden">
    <div style="background:#245F96;padding:22px 28px"><span style="color:#ffffff;font-size:20px;font-weight:bold;letter-spacing:.3px">Hezur&amp;Adar</span>
      <div style="color:#cfe0f0;font-size:12px;margin-top:2px">Nuevo pedido recibido</div></div>
    <div style="padding:28px">
      <h2 style="margin:0 0 4px;color:#1c2b36;font-size:19px">Pedido ${esc_(plain_(o.orderCode, 40))}</h2>
      <p style="margin:0 0 18px;color:#6c7d89;font-size:13px">${esc_(date_(o.createdAtServer || o.createdAt))}</p>
      <div style="background:#f5f7f9;border-radius:10px;padding:14px 16px;margin-bottom:20px">
        <table style="width:100%;border-collapse:collapse;font-size:13px;color:#33424c">
          ${row("Cliente", esc_(plain_(c.name, 200)))}
          ${row("Teléfono", esc_(plain_(c.phone, 40) || "-"))}
          ${row("Email", email ? `<a href="mailto:${esc_(email)}" style="color:#245F96;text-decoration:none">${esc_(email)}</a>` : "-")}
          ${row("Forma de pago", esc_(paymentLabel_(o, T)))}
        </table>
        ${howTo ? `<p style="margin:10px 0 0;color:#245F96;font-size:12px">Instrucción que ha visto el cliente: ${esc_(howTo)}</p>` : ""}
      </div>
      <table style="width:100%;border-collapse:collapse;margin-bottom:6px">${rows}</table>
      <table style="width:100%;border-collapse:collapse;margin-top:10px">
        <tr><td style="${td}">Subtotal</td><td style="${td};text-align:right">${esc_(eur_(subtotal))}</td></tr>
        ${shipping ? `<tr><td style="${td}">${esc_(plain_(s.method, 60) || "Envío")}</td><td style="${td};text-align:right">${esc_(eur_(shipping))}</td></tr>` : ""}
        ${fee ? `<tr><td style="${td}">${esc_(T.paypalFee)}</td><td style="${td};text-align:right">${esc_(eur_(fee))}</td></tr>` : ""}
        <tr><td style="padding:8px 0 0;color:#1c2b36;font-size:16px;font-weight:bold;border-top:1px solid #e1e8ed">Total</td>
            <td style="padding:8px 0 0;color:#245F96;font-size:16px;font-weight:bold;text-align:right;border-top:1px solid #e1e8ed">${esc_(eur_(total))}</td></tr>
      </table>
      <div style="margin-top:22px;padding-top:18px;border-top:1px solid #e1e8ed">
        <p style="margin:0 0 4px;color:#1c2b36;font-size:14px;font-weight:bold">Dirección de envío</p>
        <div style="${td}">${esc_(plain_(s.address, 300))}<br>${esc_(plain_(s.postalCode, 20))} ${esc_(plain_(s.city, 120))}${s.province ? " (" + esc_(plain_(s.province, 120)) + ")" : ""}${s.country ? "<br>" + esc_(plain_(s.country, 80)) : ""}</div>
        ${notes ? `<p style="margin:8px 0 0;color:#6c7d89;font-size:13px"><b>Notas del cliente:</b> ${esc_(notes)}</p>` : ""}
        ${o.lang === "en" ? `<p style="margin:8px 0 0;color:#6c7d89;font-size:13px"><b>🌐 El cliente ha comprado con la web en inglés.</b></p>` : ""}
      </div>
      <p style="margin:22px 0 0;font-size:13px"><a href="${SITE_URL}admin.html" style="color:#245F96">Abrir el panel de pedidos</a> · Revisa ahí el importe antes de pedir el pago.</p>
    </div>
  </div>`;
}

/* ---------------- Formulario de contacto ---------------- */

// Mensaje del formulario de la portada (assets/js/contact-form.js). Exige el reCAPTCHA
// (validado aquí con Google) y tiene tope diario, para que nadie lo use en bucle.
function sendContact_(body) {
  const msg = {
    name: String(body.name || "").trim(),
    email: String(body.email || "").trim(),
    phone: String(body.phone || "").trim(),
    message: String(body.message || "").trim(),
  };
  const valid =
    msg.name && msg.name.length <= 100 &&
    EMAIL_RE.test(msg.email) && msg.email.length <= 150 &&
    msg.phone && msg.phone.length <= 20 &&
    msg.message.length >= 5 && msg.message.length <= 3000;
  if (!valid) throw publicErr_("Revisa los datos del formulario.");
  verifyCaptcha_(String(body.captchaToken || ""));
  const lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try {
    takeDailyQuota_("contact");
    MailApp.sendEmail({
      to: NOTIFY_EMAIL,
      subject: `Mensaje de contacto · ${plain_(msg.name, 60)}`,
      htmlBody: contactEmailHtml_(msg),
      name: "HezurAdar",
      replyTo: msg.email,
    });
  } finally {
    lock.releaseLock();
  }
  return { sent: true };
}

function contactEmailHtml_(msg) {
  const td = "padding:3px 0;color:#1c2b36;font-size:14px";
  const label = "padding:3px 0;color:#6c7d89;font-size:13px;width:70px";
  return `<div style="font-family:Arial,Helvetica,sans-serif;max-width:560px;margin:0 auto;background:#ffffff;border:1px solid #e1e8ed;border-radius:12px;overflow:hidden">
    <div style="background:#245F96;padding:22px 28px"><span style="color:#ffffff;font-size:20px;font-weight:bold;letter-spacing:.3px">Hezur&amp;Adar</span></div>
    <div style="padding:26px 28px">
      <p style="margin:0 0 16px;color:#1c2b36;font-size:16px;font-weight:bold">Nuevo mensaje desde el formulario de contacto</p>
      <table style="width:100%;border-collapse:collapse;margin-bottom:16px">
        <tr><td style="${label}">Nombre</td><td style="${td}">${esc_(msg.name)}</td></tr>
        <tr><td style="${label}">Email</td><td style="${td}">${esc_(msg.email)}</td></tr>
        <tr><td style="${label}">Teléfono</td><td style="${td}">${esc_(msg.phone)}</td></tr>
      </table>
      <div style="padding:14px 16px;background:#f5f8fa;border-radius:8px;color:#1c2b36;font-size:14px;line-height:1.6;white-space:pre-wrap">${esc_(msg.message)}</div>
      <p style="margin:18px 0 0;color:#6c7d89;font-size:12px">Responde a este correo para contestar a ${esc_(msg.email)}.</p>
    </div>
  </div>`;
}

/* ---------------- Confirmación al cliente ---------------- */

function confirmCustomer_(orderId, captchaToken) {
  const pre = getOrder_(orderId);
  if (pre.customerEmailSentAt) return { sent: false, reason: "ya enviado" };
  // Cualquier fallo a partir de aquí (captcha caducado, pedido antiguo, cupo, bloqueo
  // ocupado, Gmail) se anota en el pedido para que el panel avise de que el cliente no
  // recibió nada y se pueda reenviar a mano.
  try {
    verifyCaptcha_(captchaToken);
    checkRecent_(pre);
    const lock = LockService.getScriptLock();
    lock.waitLock(15000);
    try {
      const o = getOrder_(orderId);
      if (o.customerEmailSentAt) return { sent: false, reason: "ya enviado" };
      takeDailyQuota_("confirm");
      const to = String((o.customer && o.customer.email) || "").trim().toLowerCase();
      takeDailyQuota_("to_" + Utilities.base64EncodeWebSafe(to).slice(0, 60), DAILY_LIMITS.confirmPerRecipient);
      sendCustomerEmail_(o);
    } finally {
      lock.releaseLock();
    }
  } catch (err) {
    patchOrder_(orderId, { customerEmailError: String((err && err.message) || err).slice(0, 300) });
    throw err;
  }
  const marked = markCustomerEmailed_(orderId);
  return { sent: true, warning: marked ? undefined : "Email enviado, pero no se pudo anotar en el pedido." };
}

// Solo cuenta la hora del servidor (createdAtServer): createdAt lo escribe el navegador.
function checkRecent_(o) {
  const created = new Date(o.createdAtServer || 0).getTime();
  if (!created || Date.now() - created > CONFIRM_WINDOW_MINUTES * 60 * 1000) {
    throw publicErr_("El pedido es demasiado antiguo para esta acción automática.");
  }
}

function resendCustomer_(orderId, idToken) {
  verifyAdmin_(idToken);
  const o = getOrder_(orderId);
  sendCustomerEmail_(o);
  markCustomerEmailed_(orderId);
  return { sent: true };
}

function verifyCaptcha_(token) {
  const secret = PropertiesService.getScriptProperties().getProperty("RECAPTCHA_SECRET");
  if (!secret) throw new Error("Falta RECAPTCHA_SECRET en las propiedades del script.");
  if (!token) throw publicErr_("Falta la verificación reCAPTCHA.");
  const res = UrlFetchApp.fetch("https://www.google.com/recaptcha/api/siteverify", {
    method: "post",
    payload: { secret: secret, response: token },
    muteHttpExceptions: true,
  });
  const data = JSON.parse(res.getContentText() || "{}");
  if (!data.success || SITE_HOSTNAMES.indexOf(data.hostname) === -1) throw publicErr_("La verificación reCAPTCHA no es válida o ha caducado.");
}

// Comprueba el ID token de Firebase con Identity Toolkit y que el correo sea de un admin.
function verifyAdmin_(idToken) {
  if (!idToken) throw publicErr_("Falta la sesión de administrador.");
  const res = UrlFetchApp.fetch("https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=" + FIREBASE_API_KEY, {
    method: "post",
    contentType: "application/json",
    payload: JSON.stringify({ idToken: idToken }),
    // La clave API está restringida por sitio web (Google Cloud → Credenciales): sin esta
    // cabecera, Google rechazaría la petición del script y el panel no podría reenviar
    // emails ni enviar a cortar.
    headers: { Referer: "https://hezuradar.com/" },
    muteHttpExceptions: true,
  });
  const user = ((JSON.parse(res.getContentText() || "{}").users) || [])[0];
  // Igual que isAdmin() de firestore.rules: el UID de la cuenta, o el correo si está verificado.
  const ok =
    res.getResponseCode() === 200 &&
    user &&
    (ADMIN_UIDS.indexOf(String(user.localId || "")) !== -1 ||
      (ADMIN_EMAILS.indexOf(String(user.email || "").toLowerCase()) !== -1 && user.emailVerified === true));
  if (!ok) throw publicErr_("Sesión de administrador no válida.");
}

function sendCustomerEmail_(o) {
  const c = o.customer || {};
  const email = String(c.email || "").trim();
  if (!EMAIL_RE.test(email) || email.length > 200) {
    throw publicErr_("El pedido no tiene un email de cliente válido.");
  }
  MailApp.sendEmail({
    to: email,
    subject: customerEmailSubject_(o),
    htmlBody: customerEmailHtml_(o),
    name: "HezurAdar",
    replyTo: NOTIFY_EMAIL,
  });
}

// Textos del email al cliente en el idioma en que compró (campo `lang` del pedido, que pone
// la web según el idioma elegido; los pedidos sin él son en español).
const EMAIL_TEXTS = {
  es: {
    subjects: {
      pendiente: (code) => `Pedido ${code} recibido - HezurAdar`,
      confirmado: (code) => `Pedido ${code} confirmado - HezurAdar`,
      enviado: (code) => `Pedido ${code} enviado - HezurAdar`,
      entregado: (code) => `Pedido ${code} entregado - HezurAdar`,
      cancelado: (code) => `Pedido ${code} cancelado - HezurAdar`,
    },
    thanks: (name) => `¡Gracias por tu pedido, ${name}!`,
    hello: (name) => `Hola, ${name}:`,
    intros: {
      pendiente: "Hemos recibido tu pedido. Nos pondremos en contacto contigo en breve para confirmar la disponibilidad, el envío y los datos de pago. Aquí tienes el resumen:",
      confirmado: "Hemos confirmado tu pedido y recibido el pago. Lo estamos preparando y te avisaremos en cuanto salga. Aquí tienes el resumen:",
      enviado: "¡Tu pedido ya va de camino! Aquí tienes el resumen:",
      entregado: "Tu pedido figura como entregado. ¡Esperamos que lo disfrutes! Aquí tienes el resumen:",
      cancelado: "Tu pedido ha sido cancelado. Si crees que es un error o tienes cualquier duda, responde a este correo. Este era el resumen:",
    },
    orderStatus: "Estado del pedido",
    statusNames: { pendiente: "Pendiente", confirmado: "Confirmado", enviado: "Enviado", entregado: "Entregado", cancelado: "Cancelado" },
    paid: "Pagado",
    tracking: "Nº de seguimiento",
    trackButton: "Seguir mi envío en Correos",
    orderNo: "Nº de pedido",
    date: "Fecha",
    payment: "Forma de pago",
    subtotal: "Subtotal",
    shipping: "Envío",
    total: "Total",
    quoteSoon: "Te enviaremos el presupuesto en breve.",
    address: "Dirección de envío",
    phone: "Tel",
    footer: "Si tienes cualquier duda sobre tu pedido, responde a este correo o escríbenos por WhatsApp. Condiciones de venta y devoluciones: https://hezuradar.com/condiciones.html",
    payments: { paypal: "PayPal", bizum: "Bizum", otros: "Otros" },
    paypalFriends: "PayPal (amigos y familiares)",
    paypalGoods: "PayPal (pago normal)",
    paypalFee: "Comisión de PayPal (pago normal)",
    howToPay: "Cómo pagar",
    payFriends: (acc) => `Envía el pago por PayPal a ${acc} como «amigos y familiares» (sin comisión).`,
    payGoods: (acc) => `Envía el pago por PayPal a ${acc} como pago de bienes y servicios (pago normal, con protección al comprador). La comisión de PayPal ya está sumada al total.`,
    payBizum: (tel) => `Realiza el Bizum al número ${tel}.`,
  },
  en: {
    subjects: {
      pendiente: (code) => `Order ${code} received - HezurAdar`,
      confirmado: (code) => `Order ${code} confirmed - HezurAdar`,
      enviado: (code) => `Order ${code} shipped - HezurAdar`,
      entregado: (code) => `Order ${code} delivered - HezurAdar`,
      cancelado: (code) => `Order ${code} cancelled - HezurAdar`,
    },
    thanks: (name) => `Thank you for your order, ${name}!`,
    hello: (name) => `Hi ${name},`,
    intros: {
      pendiente: "We've received your order. We'll be in touch shortly to confirm availability, shipping and payment details. Here's your summary:",
      confirmado: "We've confirmed your order and received your payment. We're getting it ready and will let you know as soon as it ships. Here's your summary:",
      enviado: "Your order is on its way! Here's your summary:",
      entregado: "Your order has been delivered. We hope you enjoy it! Here's your summary:",
      cancelado: "Your order has been cancelled. If you think this is a mistake or have any questions, just reply to this email. This was your summary:",
    },
    orderStatus: "Order status",
    statusNames: { pendiente: "Pending", confirmado: "Confirmed", enviado: "Shipped", entregado: "Delivered", cancelado: "Cancelled" },
    paid: "Paid",
    tracking: "Tracking no.",
    trackButton: "Track my parcel with Correos",
    orderNo: "Order no.",
    date: "Date",
    payment: "Payment method",
    subtotal: "Subtotal",
    shipping: "Shipping",
    total: "Total",
    quoteSoon: "We'll send you a quote shortly.",
    address: "Shipping address",
    phone: "Phone",
    footer: "If you have any questions about your order, just reply to this email or message us on WhatsApp. Terms of sale and returns: https://hezuradar.com/condiciones.html",
    payments: { paypal: "PayPal", bizum: "Bizum", otros: "Other" },
    paypalFriends: "PayPal (friends and family)",
    paypalGoods: "PayPal (goods and services)",
    paypalFee: "PayPal fee (goods and services)",
    howToPay: "How to pay",
    payFriends: (acc) => `Send the PayPal payment to ${acc} as "friends and family" (no fee).`,
    payGoods: (acc) => `Send the PayPal payment to ${acc} as goods and services (with PayPal buyer protection). The PayPal fee is already included in the total.`,
    payBizum: (tel) => `Send the Bizum payment to ${tel}.`,
  },
};

// Cuenta de PayPal y teléfono de Bizum, como en assets/js/paypal-fee.js.
const PAYPAL_ACCOUNT = "hezuradar@gmail.com";
const BIZUM_PHONE = "653713428";

// Recargo de PayPal (pago normal) incluido en el total del pedido: la web lo suma a `total`
// sin guardarlo aparte (misma regla que orderFee() de assets/js/paypal-fee.js).
function paypalFee_(o) {
  if (!o || o.paymentMethod !== "paypal" || typeof o.total !== "number") return 0;
  const fee = Math.round((o.total - (Number(o.subtotal) || 0) - (Number(o.shippingCost) || 0)) * 100) / 100;
  return fee > 0 ? fee : 0;
}

function paymentLabel_(o, T) {
  if (o.paymentMethod === "paypal") return paypalFee_(o) > 0 ? T.paypalGoods : T.paypalFriends;
  return T.payments[o.paymentMethod] || "-";
}

function paymentHowTo_(o, T) {
  if (o.paymentMethod === "bizum") return T.payBizum(BIZUM_PHONE);
  if (o.paymentMethod !== "paypal") return "";
  return paypalFee_(o) > 0 ? T.payGoods(PAYPAL_ACCOUNT) : T.payFriends(PAYPAL_ACCOUNT);
}
const SHIPPING_METHODS_EN = { "Envío ordinario": "Standard mail", "Envío certificado": "Registered mail", "Paq Light Internacional": "Paq Light Internacional", "Envío a confirmar": "Shipping to be confirmed" };

function emailLang_(o) {
  return o && o.lang === "en" ? "en" : "es";
}
function emailTexts_(o) {
  return EMAIL_TEXTS[emailLang_(o)];
}

/* ---------------- Estado y seguimiento en el email al cliente ---------------- */

// Los mismos estados que el desplegable del panel (admin.html, #o-status).
const ORDER_STEPS = ["pendiente", "confirmado", "enviado", "entregado"];
const CORREOS_TRACKING_URL = "https://www.correos.es/es/es/herramientas/localizador/envios/detalle?tracking-number=";
const STATUS_COLORS = { done: "#2e7d32", current: "#245F96", todo: "#c5d0d8" };

// Pedidos sin estado (los recién creados) o con uno desconocido cuentan como pendientes.
function orderStatus_(o) {
  const st = String((o && o.status) || "");
  return st === "cancelado" || ORDER_STEPS.indexOf(st) !== -1 ? st : "pendiente";
}

function customerEmailSubject_(o) {
  return emailTexts_(o).subjects[orderStatus_(o)](plain_(o.orderCode, 40));
}

// El número lo escribe el admin, pero va dentro de un enlace: solo letras, cifras y guiones.
function trackingNumber_(o) {
  const t = String((o && o.trackingNumber) || "").replace(/\s+/g, "").toUpperCase();
  return /^[A-Z0-9-]{4,40}$/.test(t) ? t : "";
}

// Barra de progreso en tablas (lo único que respetan todos los clientes de correo):
// pasos hechos en verde con ✓, el actual en azul y los siguientes en gris.
// Cancelado no tiene pasos: va en un recuadro rojo.
function statusBlockHtml_(o, T) {
  const st = orderStatus_(o);
  const box = "border-radius:10px;padding:14px 16px;margin-bottom:20px";
  if (st === "cancelado") {
    return `<div style="${box};border:1px solid #c0392b;background:#fdecea;color:#8a1f13;font-size:15px;font-weight:bold">✕ ${esc_(T.orderStatus)}: ${esc_(T.statusNames.cancelado)}</div>`;
  }
  const current = ORDER_STEPS.indexOf(st);
  // El último paso, una vez alcanzado, se pinta como hecho (verde), no como "en curso".
  const state = (i) => (i < current || (i === current && i === ORDER_STEPS.length - 1) ? "done" : i === current ? "current" : "todo");
  const bars = ORDER_STEPS.map(
    (s, i) => `<td style="width:25%;padding:0 2px"><div style="height:6px;border-radius:3px;background:${STATUS_COLORS[state(i)]};font-size:0;line-height:0">&nbsp;</div></td>`
  ).join("");
  const labels = ORDER_STEPS.map((s, i) => {
    const k = state(i);
    const mark = k === "done" ? "✓ " : k === "current" ? "● " : "";
    const color = k === "todo" ? "#8a99a5" : STATUS_COLORS[k];
    return `<td style="width:25%;padding:6px 2px 0;text-align:center;font-size:12px;color:${color};${k === "todo" ? "" : "font-weight:bold"}">${mark}${esc_(T.statusNames[s])}</td>`;
  }).join("");
  const tn = trackingNumber_(o);
  const tracking = tn
    ? `<div style="margin-top:14px;padding-top:12px;border-top:1px solid #dbe4ea;font-size:13px;color:#33424c">${esc_(T.tracking)}: <b>${esc_(tn)}</b>
        <div style="margin-top:10px"><a href="${esc_(CORREOS_TRACKING_URL + encodeURIComponent(tn))}" style="display:inline-block;background:#245F96;color:#ffffff;text-decoration:none;font-weight:bold;font-size:14px;padding:10px 18px;border-radius:8px">🚚 ${esc_(T.trackButton)}</a></div></div>`
    : "";
  const color = state(current) === "done" ? STATUS_COLORS.done : STATUS_COLORS.current;
  return `<div style="${box};border:1px solid #dbe4ea;background:#f5f7f9">
      <div style="font-size:13px;color:#6c7d89;margin-bottom:10px">${esc_(T.orderStatus)}: <b style="color:${color};font-size:15px">${esc_(T.statusNames[st])}</b></div>
      <table style="width:100%;border-collapse:collapse;table-layout:fixed"><tr>${bars}</tr><tr>${labels}</tr></table>
      ${tracking}
    </div>`;
}

// Traducciones de la web (assets/js/i18n-en.js): así los nombres de producto del email
// coinciden con los que vio el cliente. Se descargan una vez por ejecución.
let siteDictEn_ = null;
function loadSiteDictEn_() {
  if (siteDictEn_) return siteDictEn_;
  siteDictEn_ = {};
  try {
    const res = UrlFetchApp.fetch(SITE_URL + "assets/js/i18n-en.js", { muteHttpExceptions: true });
    const m = res.getResponseCode() === 200 && /window\.HA_I18N_DICT = (\{[\s\S]*?\});\n/.exec(res.getContentText());
    if (m) siteDictEn_ = JSON.parse(m[1]);
  } catch (err) {
    console.warn("No se pudieron cargar las traducciones de la web: " + err);
  }
  return siteDictEn_;
}
// Texto en inglés: el de la web si existe; si no, el traductor de Google; si falla, tal cual.
function toEnglish_(text) {
  const s = String(text || "").replace(/\s+/g, " ").trim();
  if (!s) return s;
  const key = s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const hit = loadSiteDictEn_()[key];
  if (typeof hit === "string") return hit.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
  try {
    return LanguageApp.translate(s, "es", "en") || s;
  } catch (err) {
    return s;
  }
}

// Al marcar el envío se borra el error de un intento anterior (campo en la máscara sin valor).
function markCustomerEmailed_(orderId) {
  return patchOrder_(orderId, { customerEmailSentAt: new Date().toISOString() }, ["customerEmailError"]);
}

// Actualiza campos de texto del pedido (y borra los de `clear`), con un reintento.
// Devuelve false si no se pudo, para avisar sin dar por fallida la operación.
function patchOrder_(orderId, values, clear) {
  const paths = Object.keys(values).concat(clear || []);
  const url = firestoreUrl_(orderId) + "?" + paths.map((p) => "updateMask.fieldPaths=" + p).join("&");
  const fields = {};
  Object.keys(values).forEach((k) => (fields[k] = { stringValue: String(values[k]) }));
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = UrlFetchApp.fetch(url, {
        method: "patch",
        contentType: "application/json",
        headers: firestoreHeaders_(),
        muteHttpExceptions: true,
        payload: JSON.stringify({ fields }),
      });
      if (res.getResponseCode() === 200) return true;
      console.warn("No se pudo actualizar el pedido (" + paths.join(", ") + "): " + res.getContentText());
    } catch (err) {
      console.warn("No se pudo actualizar el pedido (" + paths.join(", ") + "): " + err);
    }
    Utilities.sleep(800);
  }
  return false;
}


function eur_(n) {
  return (Number(n) || 0).toFixed(2).replace(".", ",") + " €";
}

// Mismo diseño que tenía la plantilla de EmailJS, pero montado aquí con datos escapados.
// Cualquiera puede crear un pedido con el email de otra persona: los textos libres que
// escribe el cliente (nombre, dirección) se recortan y pierden los enlaces, y las notas
// no se incluyen, para que este correo no sirva para mandar phishing desde la tienda.
function plain_(str, max) {
  return String(str == null ? "" : str)
    .replace(/(h[xt]{2}ps?:?\/\/|www\.)\S*/gi, "[enlace eliminado]")
    // Cualquier "algo.dominio" pegado (también camuflado como [.] o (dot)), sea cual sea el dominio.
    .replace(/\b[\w-]{2,}(\.|\s*(\[\.\]|\(dot\)|\[dot\])\s*)[a-z]{2,}\b\S*/gi, "[enlace eliminado]")
    .slice(0, max || 120);
}

// Miniatura de cada producto (email al cliente y aviso al negocio).
// La ruta la escribe el navegador del cliente: solo se aceptan fotos de producto de la
// propia web, así el correo no puede cargar imágenes de otro sitio.
const SITE_URL = "https://hezuradar.com/";

function itemThumbUrl_(path) {
  const p = String(path || "").replace(/^\/+/, "");
  if (!/^images\/products\/[\w.-]+\.(webp|jpe?g|png)$/i.test(p)) return "";
  const i = p.lastIndexOf(".");
  return SITE_URL + p.slice(0, i) + "-thumb" + p.slice(i);
}

function itemThumbCell_(it) {
  const url = itemThumbUrl_(it.image);
  return `<td style="width:64px;padding:10px 12px 10px 0;border-bottom:1px solid #e1e8ed;vertical-align:middle">${
    url
      ? `<img src="${esc_(url)}" width="56" height="56" alt="" style="display:block;width:56px;height:56px;object-fit:cover;border-radius:8px;border:1px solid #e1e8ed">`
      : ""
  }</td>`;
}

function customerEmailHtml_(o) {
  const c0 = o.customer || {};
  const s0 = o.shipping || {};
  const c = { name: plain_(c0.name, 80), phone: plain_(c0.phone, 40) };
  const s = {
    address: plain_(s0.address, 160),
    postalCode: plain_(s0.postalCode, 20),
    city: plain_(s0.city, 80),
    province: plain_(s0.province, 80),
    country: plain_(s0.country, 80),
    method: plain_(s0.method, 60),
  };
  const T = emailTexts_(o);
  const en = emailLang_(o) === "en";
  // En inglés, nombres de producto, modalidad de envío y país como los vio el cliente.
  const title = (s) => (en ? toEnglish_(s) : s);
  const method = en ? SHIPPING_METHODS_EN[s.method] || toEnglish_(s.method) : s.method;
  const country = en && s.country ? toEnglish_(s.country) : s.country;
  const items = Array.isArray(o.items) ? o.items : [];
  const subtotal = Number(o.subtotal) || 0;
  const shipping = Number(o.shippingCost) || 0;
  const total = typeof o.total === "number" ? o.total : subtotal + shipping;
  const fee = paypalFee_(o);
  // Pago: instrucciones solo mientras está pendiente; después, "Pagado"; si se cancela, nada.
  const status = orderStatus_(o);
  const pending = status === "pendiente";
  const cancelled = status === "cancelado";
  const howTo = pending ? paymentHowTo_(o, T) : "";
  const paymentValue =
    esc_(paymentLabel_(o, T)) +
    (pending ? "" : ` &nbsp;<span style="display:inline-block;background:#e6f4ea;color:#2e7d32;font-weight:bold;border-radius:10px;padding:1px 8px">✓ ${esc_(T.paid)}</span>`);
  const td = "padding:4px 0;color:#33424c;font-size:13px";
  const rows = items
    .map(
      (it) => `<tr>
        ${itemThumbCell_(it)}
        <td style="padding:10px 0;border-bottom:1px solid #e1e8ed;color:#1c2b36;font-size:14px">${esc_(plain_(title(it.title), 120))}
          <div style="color:#6c7d89;font-size:12px">${esc_(Number(it.qty) || 0)} × ${esc_(eur_(it.price))}</div></td>
        <td style="padding:10px 0;border-bottom:1px solid #e1e8ed;color:#1c2b36;font-size:14px;text-align:right;white-space:nowrap">${esc_(eur_((Number(it.price) || 0) * (Number(it.qty) || 0)))}</td>
      </tr>`
    )
    .join("");
  const priced = subtotal > 0;
  return `<div style="font-family:Arial,Helvetica,sans-serif;max-width:560px;margin:0 auto;background:#ffffff;border:1px solid #e1e8ed;border-radius:12px;overflow:hidden">
    <div style="background:#245F96;padding:22px 28px"><span style="color:#ffffff;font-size:20px;font-weight:bold;letter-spacing:.3px">HezurAdar</span></div>
    <div style="padding:28px">
      <h2 style="margin:0 0 6px;color:#1c2b36;font-size:19px">${esc_(pending ? T.thanks(c.name || "") : T.hello(c.name || ""))}</h2>
      <p style="margin:0 0 18px;color:#33424c;font-size:14px;line-height:1.5">${esc_(T.intros[status])}</p>
      ${statusBlockHtml_(o, T)}
      <div style="background:#f5f7f9;border-radius:10px;padding:14px 16px;margin-bottom:20px">
        <table style="width:100%;border-collapse:collapse;font-size:13px;color:#33424c">
          <tr><td style="padding:2px 0"><b>${esc_(T.orderNo)}</b></td><td style="padding:2px 0;text-align:right">${esc_(plain_(o.orderCode, 40))}</td></tr>
          <tr><td style="padding:2px 0"><b>${esc_(T.date)}</b></td><td style="padding:2px 0;text-align:right">${esc_(date_(o.createdAt))}</td></tr>
          ${cancelled ? "" : `<tr><td style="padding:2px 0"><b>${esc_(T.payment)}</b></td><td style="padding:2px 0;text-align:right">${paymentValue}</td></tr>`}
        </table>
      </div>
      ${howTo ? `<div style="border:1px solid #245F96;background:#eaf2fb;border-radius:10px;padding:12px 16px;margin-bottom:20px;color:#1c2b36;font-size:13px;line-height:1.5"><b>${esc_(T.howToPay)}:</b> ${esc_(howTo)}</div>` : ""}
      <table style="width:100%;border-collapse:collapse;margin-bottom:6px">${rows}</table>
      ${priced ? `<table style="width:100%;border-collapse:collapse;margin-top:10px">
        <tr><td style="${td}">${esc_(T.subtotal)}</td><td style="${td};text-align:right">${esc_(eur_(subtotal))}</td></tr>
        ${shipping ? `<tr><td style="${td}">${esc_(method || T.shipping)}</td><td style="${td};text-align:right">${esc_(eur_(shipping))}</td></tr>` : ""}
        ${fee ? `<tr><td style="${td}">${esc_(T.paypalFee)}</td><td style="${td};text-align:right">${esc_(eur_(fee))}</td></tr>` : ""}
        <tr><td style="padding:8px 0 0;color:#1c2b36;font-size:16px;font-weight:bold;border-top:1px solid #e1e8ed">${esc_(T.total)}</td>
            <td style="padding:8px 0 0;color:#245F96;font-size:16px;font-weight:bold;text-align:right;border-top:1px solid #e1e8ed">${esc_(eur_(total))}</td></tr>
      </table>` : `<p style="color:#33424c;font-size:13px">${esc_(T.quoteSoon)}</p>`}
      <div style="margin-top:22px;padding-top:18px;border-top:1px solid #e1e8ed">
        <p style="margin:0 0 4px;color:#1c2b36;font-size:14px;font-weight:bold">${esc_(T.address)}</p>
        <div style="${td}">${esc_(c.name || "")}<br>${esc_(s.address || "")}<br>${esc_(s.postalCode || "")} ${esc_(s.city || "")}${s.province ? " (" + esc_(s.province) + ")" : ""}${country ? "<br>" + esc_(country) : ""}<br>${esc_(T.phone)}: ${esc_(c.phone || "")}</div>
      </div>
      <p style="margin:22px 0 0;color:#6c7d89;font-size:12px;line-height:1.5">${esc_(T.footer)}</p>
    </div>
  </div>`;
}

/* ---------------- Drive ---------------- */

function getOrCreateFolder_(parent, name) {
  const it = parent.getFoldersByName(name);
  return it.hasNext() ? it.next() : parent.createFolder(name);
}

function putFile_(folder, blob) {
  const name = blob.getName();
  const existing = folder.getFilesByName(name);
  while (existing.hasNext()) existing.next().setTrashed(true);
  folder.createFile(blob);
  return name;
}

function dataUrlToBlob_(dataUrl, mimeType, name) {
  const comma = dataUrl.indexOf(",");
  const meta = dataUrl.substring(5, comma);
  const type = mimeType || meta.replace(/;base64$/i, "") || "application/octet-stream";
  return Utilities.newBlob(Utilities.base64Decode(dataUrl.substring(comma + 1)), type, name);
}

// El pedido lo escribe el cliente: la imagen del diseño solo se acepta si de verdad es
// un JPEG/PNG en base64, y el archivo original solo con una extensión de la lista
// (cualquier otra se guarda como .bin y como binario genérico, sin poder ejecutarse).
const SAFE_CLIENT_EXTS = { pdf: "application/pdf", dxf: "application/dxf", svg: "image/svg+xml", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg" };

function isImageDataUrl_(s) {
  return typeof s === "string" && /^data:image\/(jpeg|png);base64,[A-Za-z0-9+\/=]+$/.test(s);
}

function safeClientFileName_(fileName) {
  const base = safeName_(fileName).replace(/[^\w.\- ]+/g, "_").slice(0, 80) || "archivo-cliente";
  const dot = base.lastIndexOf(".");
  const ext = dot > 0 ? base.slice(dot + 1).toLowerCase() : "";
  const stem = (dot > 0 ? base.slice(0, dot) : base).replace(/\./g, "_");
  return stem + "." + (SAFE_CLIENT_EXTS[ext] ? ext : "bin");
}

function safeMime_(fileName) {
  const ext = fileName.slice(fileName.lastIndexOf(".") + 1).toLowerCase();
  return SAFE_CLIENT_EXTS[ext] || "application/octet-stream";
}

// Drive admite casi cualquier carácter, pero quitamos barras y espacios de más
// para que el mismo cliente caiga siempre en la misma carpeta.
function safeName_(s) {
  return String(s || "").replace(/[\/\\]/g, "-").replace(/\s+/g, " ").trim().slice(0, 120);
}

/* ---------------- Firestore (REST con la cuenta del propietario) ---------------- */

function firestoreUrl_(orderId) {
  return `https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT_ID}/databases/(default)/documents/orders/${orderId}`;
}

function firestoreHeaders_() {
  return {
    Authorization: "Bearer " + ScriptApp.getOAuthToken(),
    // Sin esto Google imputa la llamada al proyecto interno del script, que no
    // tiene activada la API de Firestore.
    "X-Goog-User-Project": FIREBASE_PROJECT_ID,
  };
}

// Con reintentos ante fallos pasajeros de red o de Firestore (no ante un 404).
function getOrder_(orderId) {
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = UrlFetchApp.fetch(firestoreUrl_(orderId), { headers: firestoreHeaders_(), muteHttpExceptions: true });
      const status = res.getResponseCode();
      if (status === 404) throw publicErr_("No existe ese pedido.");
      if (status === 200) return decodeFields_(JSON.parse(res.getContentText()).fields || {});
      lastErr = new Error("Firestore respondió " + status + ": " + res.getContentText());
    } catch (err) {
      if (err.isPublic) throw err;
      lastErr = err;
    }
    Utilities.sleep(700 * (attempt + 1));
  }
  throw lastErr;
}

// No es crítico (los archivos ya están en Drive), pero si no se guarda, la siguiente
// llamada volvería a exportar y avisar: se devuelve false para avisar al panel.
function markExported_(orderId, folderUrl) {
  // Borra el exportError de un intento anterior fallido.
  return patchOrder_(orderId, { driveFolderUrl: folderUrl, driveExportedAt: new Date().toISOString() }, ["exportError"]);
}

function decodeFields_(fields) {
  const out = {};
  Object.keys(fields).forEach((k) => (out[k] = decodeValue_(fields[k])));
  return out;
}

function decodeValue_(v) {
  if ("stringValue" in v) return v.stringValue;
  if ("integerValue" in v) return Number(v.integerValue);
  if ("doubleValue" in v) return v.doubleValue;
  if ("booleanValue" in v) return v.booleanValue;
  if ("timestampValue" in v) return v.timestampValue;
  if ("mapValue" in v) return decodeFields_(v.mapValue.fields || {});
  if ("arrayValue" in v) return (v.arrayValue.values || []).map(decodeValue_);
  return null;
}

/* ---------------- Nota del pedido (HTML → PDF) ---------------- */

function noteHtml_(o, orderId, designs) {
  const c = o.customer || {};
  const notes = (o.shipping && o.shipping.notes) || "";
  const many = designs.length > 1;
  const pieces = designs
    .map((ds, i) => {
      const d = ds.design || {};
      return `
    <h3>${many ? `Diseño ${i + 1} · ${esc_(DESIGN_KINDS[ds.kind] || "Diseño")} · ${esc_(ds.orderCode || "")}` : "Pieza"}</h3>
    <div>Material: <b>${esc_((ds.material && ds.material.label) || "-")}</b></div>
    <div>Cantidad: <b>${esc_(ds.qty || 1)}</b></div>
    ${d.fileName ? `<div>Archivo del cliente: ${esc_(d.fileName)}</div>` : ""}
    ${d.fileTooLargeToEmbed ? `<p class="warn">El archivo original era demasiado grande para guardarlo: hay que pedírselo al cliente.</p>` : ""}
    ${d.fileInDrive ? `<p>El archivo original está en la carpeta de Drive del pedido ${esc_(ds.orderCode || "")}.</p>` : ""}
    ${isImageDataUrl_(d.snapshot) ? `<img src="${d.snapshot}">` : ""}`;
    })
    .join("");
  // En un pedido agrupado se listan también los demás productos (sin precios).
  const others = many || (o.items || []).length > designs.length
    ? `<h3>Productos del pedido</h3>` +
      (o.items || []).map((it) => `<div>${esc_(Number(it.qty) || 0)}× ${esc_(it.title)}</div>`).join("")
    : "";

  return `<!DOCTYPE html><html><head><meta charset="UTF-8"><style>
    body{font-family:Arial,Helvetica,sans-serif;color:#222;font-size:13px}
    .head{border-bottom:2px solid #245F96;padding-bottom:10px;margin-bottom:14px}
    .brand{font-size:20px;font-weight:bold;color:#245F96}
    .doc{font-size:15px;font-weight:bold;margin-top:6px}
    h3{font-size:13px;color:#245F96;margin:16px 0 6px}
    .notes{padding:8px 10px;border:1px solid #245F96;background:#eaf2fb}
    .warn{padding:8px 10px;border:1px solid #c0392b;background:#fdecea;color:#8a1f13}
    img{max-width:420px;border:1px solid #ddd;margin-top:6px}
  </style></head><body>
    <div class="head">
      <div class="brand">HezurAdar</div>
      <div class="doc">Nota de pedido · ${esc_(designsLabel_(designs))}</div>
      <div>Pedido ${esc_(o.orderCode || orderId)} · ${esc_(date_(o.createdAt))} · Estado: ${esc_(o.status || "pendiente")}</div>
    </div>
    ${pieces}
    ${others}

    ${notes ? `<h3>Nota del cliente</h3><div class="notes">${esc_(notes).replace(/\n/g, "<br>")}</div>` : ""}

    <h3>Cliente</h3>
    <div><b>${esc_(c.name || "-")}</b></div>
    ${c.phone ? `<div>Tel: ${esc_(c.phone)}</div>` : ""}
    ${c.email ? `<div>Email: ${esc_(c.email)}</div>` : ""}
  </body></html>`;
}

function esc_(str) {
  return String(str == null ? "" : str).replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
}

function qty_(o) {
  return ((o.items || [])[0] || {}).qty || 1;
}

function date_(iso) {
  if (!iso) return "";
  return Utilities.formatDate(new Date(iso), "Europe/Madrid", "dd/MM/yyyy HH:mm");
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
