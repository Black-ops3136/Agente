require('dotenv').config();
const express = require('express');
const axios = require('axios');
const { createClient } = require('@supabase/supabase-js');
const { SYSTEM_PROMPT_CLIENTE } = require('./knowledge');

const app = express();
app.use(express.json());

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY);
const OWNER_PHONE = process.env.OWNER_PHONE; // Ej: 573113348774
const GEMINI_MODEL = 'gemini-2.5-flash';

function generarCodigo() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 8; i++) code += chars.charAt(Math.floor(Math.random() * chars.length));
  return code;
}

async function enviarWhatsApp(to, text) {
  await axios.post(
    `https://graph.facebook.com/v21.0/${process.env.PHONE_NUMBER_ID}/messages`,
    { messaging_product: 'whatsapp', to, text: { body: text } },
    { headers: { Authorization: `Bearer ${process.env.WHATSAPP_TOKEN}` } }
  );
}

// Llamada a Gemini (soporta systemInstruction, historial y function calling)
async function llamarGemini({ systemInstruction, contents, tools = null, temperature = 0.2 }) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${process.env.GEMINI_API_KEY}`;

  const body = {
    contents,
    generationConfig: { temperature }
  };

  if (systemInstruction) {
    body.systemInstruction = {
      parts: [{ text: systemInstruction }]
    };
  }

  if (tools) {
    body.tools = tools;
  }

  const res = await axios.post(url, body);
  const candidate = res.data.candidates?.[0];
  const parts = candidate?.content?.parts || [];
  return parts;
}

const geminiTools = [
  {
    functionDeclarations: [
      {
        name: 'verificar_y_crear_reserva',
        description: 'Verifica disponibilidad (30 min entre partidas y cierre 23:00) y registra en blackops_business_reservations y blackops_business_payments.',
        parameters: {
          type: 'OBJECT',
          properties: {
            nombre: { type: 'STRING' },
            correo: { type: 'STRING' },
            paquete: { type: 'STRING', enum: ['Estandar', 'Tactico', 'Elite', 'Personalizado'] },
            duracion_minutos: { type: 'INTEGER' },
            jugadores: { type: 'INTEGER' },
            fecha: { type: 'STRING', description: 'YYYY-MM-DD' },
            hora_inicio: { type: 'STRING', description: 'HH:MM en 24h, zona -05:00' },
            total_cop: { type: 'INTEGER' },
            anticipo_cop: { type: 'INTEGER' },
            metodo_pago: { type: 'STRING' }
          },
          required: ['nombre', 'correo', 'paquete', 'duracion_minutos', 'jugadores', 'fecha', 'hora_inicio', 'total_cop', 'anticipo_cop', 'metodo_pago']
        }
      }
    ]
  }
];

async function ejecutarCreacionReserva(args, celularCliente) {
  if (args.jugadores < 2 || args.jugadores > 10) {
    return { ok: false, error: 'La reserva normal es de mínimo 2 y máximo 10 jugadores.' };
  }

  const [h, m] = args.hora_inicio.split(':').map(Number);
  const inicioMin = h * 60 + m;
  const finMin = inicioMin + args.duracion_minutos;
  if (inicioMin < 8 * 60 || finMin > 23 * 60 || m % 30 !== 0) {
    return { ok: false, error: 'Horario inválido: abre 8:00 a. m., inicia cada 30 min y termina antes de las 11:00 p. m.' };
  }

  const { data: existentes } = await supabase
    .from('blackops_business_reservations')
    .select('starts_at, status')
    .eq('reservation_date', args.fecha)
    .not('status', 'in', '("Cancelada","Expirada")');

  for (const r of existentes || []) {
    const startDate = new Date(r.starts_at);
    const co = new Date(startDate.getTime() - 5 * 60 * 60 * 1000);
    const rIni = co.getUTCHours() * 60 + co.getUTCMinutes() - 30;
    const rFin = rIni + 120 + 60;
    if (inicioMin < rFin && finMin > rIni) {
      return { ok: false, error: 'Ese horario choca con otra reserva o con los 30 min de alistamiento del campo.' };
    }
  }

  const reservation_code = generarCodigo();
  const startsAtIso = `${args.fecha}T${args.hora_inicio}:00-05:00`;

  const { data: reserva, error: errRes } = await supabase
    .from('blackops_business_reservations')
    .insert([{
      reservation_code,
      status: 'Pendiente de pago',
      reservation_date: args.fecha,
      starts_at: startsAtIso,
      players: args.jugadores,
      package_type: args.paquete,
      total_cop: args.total_cop
    }])
    .select()
    .single();

  if (errRes || !reserva) {
    return { ok: false, error: 'Error creando reserva en blackops_business_reservations.' };
  }

  await supabase.from('blackops_business_payments').insert([{
    reservation_id: reserva.id,
    status: 'pending',
    amount_cop: args.anticipo_cop
  }]);

  await supabase.from('blackops_messages').insert([{
    id: `res_${reservation_code}_${Date.now()}`,
    sender: celularCliente,
    body: `[RESERVA ${reservation_code}] Cliente: ${args.nombre} (${args.correo}) | ${args.fecha} ${args.hora_inicio} | ${args.paquete} x${args.jugadores} | Total: $${args.total_cop} | Pago: ${args.metodo_pago}`
  }]);

  const avisoDueno =
    `🎯 *NUEVA RESERVA (#${reservation_code})*\n` +
    `• Cliente: ${args.nombre} (${celularCliente} | ${args.correo})\n` +
    `• Fecha/Hora: ${args.fecha} a las ${args.hora_inicio}\n` +
    `• Paquete: ${args.paquete} (${args.jugadores} jugadores)\n` +
    `• Total: $${args.total_cop.toLocaleString('es-CO')} | A registrar/cobrar ahora: $${args.anticipo_cop.toLocaleString('es-CO')} (${args.metodo_pago})\n` +
    `• Estado: Pendiente de pago\n\n` +
    `Responde *CONFIRMAR ${reservation_code}* para agendar o *CANCELAR ${reservation_code}* para anular.`;

  await enviarWhatsApp(OWNER_PHONE, avisoDueno);
  return { ok: true, codigo: reservation_code };
}

async function manejarDueno(texto) {
  const cmd = texto.trim();

  const matchConfirmar = cmd.match(/^CONFIRMAR\s+([A-Z0-9]{8})$/i);
  if (matchConfirmar) {
    const code = matchConfirmar[1].toUpperCase();
    const { data: resRow, error } = await supabase
      .from('blackops_business_reservations')
      .update({ status: 'Agendada', updated_at: new Date().toISOString() })
      .eq('reservation_code', code)
      .select()
      .single();

    if (error || !resRow) return `No encontré ninguna reserva con código *${code}*.`;

    await supabase
      .from('blackops_business_payments')
      .update({ status: 'verified', verified_at: new Date().toISOString(), updated_at: new Date().toISOString() })
      .eq('reservation_id', resRow.id);

    const { data: logMsg } = await supabase
      .from('blackops_messages')
      .select('sender')
      .ilike('body', `%${code}%`)
      .order('stored_at', { ascending: false })
      .limit(1)
      .single();

    if (logMsg?.sender && logMsg.sender !== OWNER_PHONE) {
      await enviarWhatsApp(
        logMsg.sender,
        `¡Pago confirmado! Tu reserva quedó *Agendada* ✅\n\n` +
        `• *Código activo:* ${code}\n` +
        `• *Fecha:* ${resRow.reservation_date}\n` +
        `• *Paquete:* ${resRow.package_type} (${resRow.players} jugadores)\n` +
        `• *Total:* $${Number(resRow.total_cop).toLocaleString('es-CO')}\n\n` +
        `Llega *30 minutos antes* para la inducción de seguridad. ¡Te esperamos!`
      );
    }

    return `Listo. Reserva *${code}* marcada como *Agendada* y pago verificado.`;
  }

  const matchCancelar = cmd.match(/^CANCELAR\s+([A-Z0-9]{8})$/i);
  if (matchCancelar) {
    const code = matchCancelar[1].toUpperCase();
    const { data } = await supabase
      .from('blackops_business_reservations')
      .update({ status: 'Cancelada', updated_at: new Date().toISOString() })
      .eq('reservation_code', code)
      .select()
      .single();
    if (!data) return `No encontré el código *${code}*.`;
    return `Reserva *${code}* cancelada.`;
  }

  const { data: reservas } = await supabase
    .from('blackops_business_reservations')
    .select('*')
    .order('reservation_date', { ascending: true })
    .limit(25);

  const { data: mensajes } = await supabase
    .from('blackops_messages')
    .select('sender, body, stored_at')
    .order('stored_at', { ascending: false })
    .limit(30);

  const parts = await llamarGemini({
    systemInstruction: `Eres Secretario, el asistente privado del dueño de Black Ops Paintball. Responde breve, claro y con datos exactos.\nReservas: ${JSON.stringify(reservas)}\nMensajes recientes: ${JSON.stringify(mensajes)}`,
    contents: [{ role: 'user', parts: [{ text: texto }] }],
    temperature: 0.2
  });

  return parts.map(p => p.text || '').join('').trim() || 'No pude generar respuesta.';
}

async function manejarCliente(celular, texto) {
  await supabase.from('blackops_messages').insert([{
    id: `msg_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    sender: celular,
    body: texto
  }]);

  const { data: historial } = await supabase
    .from('blackops_messages')
    .select('sender, body')
    .eq('sender', celular)
    .order('stored_at', { ascending: false })
    .limit(8);

  const contents = (historial || []).reverse().map(m => ({
    role: 'user',
    parts: [{ text: m.body }]
  }));

  let parts = await llamarGemini({
    systemInstruction: SYSTEM_PROMPT_CLIENTE,
    contents,
    tools: geminiTools,
    temperature: 0.2
  });

  const fnCallPart = parts.find(p => p.functionCall);
  if (fnCallPart && fnCallPart.functionCall.name === 'verificar_y_crear_reserva') {
    const args = fnCallPart.functionCall.args;
    const resultado = await ejecutarCreacionReserva(args, celular);

    contents.push({
      role: 'model',
      parts: [{ functionCall: fnCallPart.functionCall }]
    });

    contents.push({
      role: 'user',
      parts: [{
        functionResponse: {
          name: 'verificar_y_crear_reserva',
          response: resultado
        }
      }]
    });

    parts = await llamarGemini({
      systemInstruction: SYSTEM_PROMPT_CLIENTE,
      contents,
      tools: geminiTools,
      temperature: 0.2
    });
  }

  return parts.map(p => p.text || '').join('').trim() || 'Escribe por WhatsApp al 311 334 8774 para ayudarte.';
}

app.get('/health', (req, res) => res.status(200).send('OK'));

app.get('/webhook', (req, res) => {
  if (req.query['hub.verify_token'] === process.env.VERIFY_TOKEN) {
    return res.send(req.query['hub.challenge']);
  }
  res.sendStatus(403);
});

app.post('/webhook', async (req, res) => {
  res.sendStatus(200);
  try {
    const entry = req.body.entry?.[0]?.changes?.[0]?.value;
    const message = entry?.messages?.[0];
    if (!message) return;

    const from = message.from;

    if (message.type === 'image' && from !== OWNER_PHONE) {
      await enviarWhatsApp(OWNER_PHONE, `📸 El cliente *${from}* envió una imagen (posible comprobante Nequi). Confirma con *CONFIRMAR [CODIGO]*.`);
      await enviarWhatsApp(from, '¡Recibí la imagen! Ya se la pasé al equipo para verificar el pago. Apenas lo confirmen te aviso por aquí.');
      return;
    }

    if (message.type !== 'text') return;
    const texto = message.text.body;

    if (from === OWNER_PHONE) {
      const resp = await manejarDueno(texto);
      await enviarWhatsApp(OWNER_PHONE, resp);
    } else {
      const resp = await manejarCliente(from, texto);
      await enviarWhatsApp(from, resp);
    }
  } catch (err) {
    console.error('Error webhook:', err.response?.data || err.message);
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Secretario activo con Gemini en puerto ${PORT}`));
