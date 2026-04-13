require('dotenv').config();
const TelegramBot = require('node-telegram-bot-api');
const Anthropic   = require('@anthropic-ai/sdk');
const db          = require('./db');

const bot    = new TelegramBot(process.env.TELEGRAM_TOKEN, { polling: true });
const claude = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

// ── Historial de conversación por usuario ──────────────────────────────────
const history = {};

// ── Definición de herramientas ─────────────────────────────────────────────
const TOOLS = [
  {
    name: 'listar_tareas',
    description: 'Lista todas las tareas. Puedes filtrar por estado: todo, progress, done.',
    input_schema: {
      type: 'object',
      properties: {
        status: {
          type: 'string',
          enum: ['todo', 'progress', 'done'],
          description: 'Filtrar por estado (opcional). Si no se indica, lista todas.'
        }
      },
      required: []
    }
  },
  {
    name: 'agregar_tarea',
    description: 'Agrega una nueva tarea a la lista.',
    input_schema: {
      type: 'object',
      properties: {
        texto:    { type: 'string',  description: 'Descripción de la tarea.' },
        prioridad:{ type: 'integer', description: 'Prioridad del 1 al 10. Por defecto 5.', minimum: 1, maximum: 10 },
        estado:   { type: 'string',  enum: ['todo','progress','done'], description: 'Estado inicial. Por defecto: todo.' }
      },
      required: ['texto']
    }
  },
  {
    name: 'editar_tarea',
    description: 'Edita el texto, estado o prioridad de una tarea existente. Usa el ID o busca por texto.',
    input_schema: {
      type: 'object',
      properties: {
        id:        { type: 'integer', description: 'ID numérico de la tarea (si lo sabes).' },
        buscar:    { type: 'string',  description: 'Texto para buscar la tarea si no tienes el ID.' },
        nuevo_texto:    { type: 'string',  description: 'Nuevo texto de la tarea.' },
        nuevo_estado:   { type: 'string',  enum: ['todo','progress','done'], description: 'Nuevo estado.' },
        nueva_prioridad:{ type: 'integer', description: 'Nueva prioridad del 1 al 10.', minimum: 1, maximum: 10 }
      },
      required: []
    }
  },
  {
    name: 'eliminar_tarea',
    description: 'Elimina una tarea por ID o por texto.',
    input_schema: {
      type: 'object',
      properties: {
        id:     { type: 'integer', description: 'ID numérico de la tarea.' },
        buscar: { type: 'string',  description: 'Texto para encontrar la tarea si no tienes el ID.' }
      },
      required: []
    }
  }
];

// ── Ejecutor de herramientas ───────────────────────────────────────────────
async function runTool(name, input) {
  const STATUS_LABEL = { todo: 'Por hacer', progress: 'En progreso', done: 'Hecho' };

  if (name === 'listar_tareas') {
    const tasks = await db.getTasks(input.status);
    if (!tasks.length) return 'No hay tareas' + (input.status ? ` con estado "${STATUS_LABEL[input.status]}"` : '') + '.';
    return tasks.map(t =>
      `• [${t.id}] ${t.text}\n  Estado: ${STATUS_LABEL[t.status]} | Prioridad: ${t.priority}`
    ).join('\n');
  }

  if (name === 'agregar_tarea') {
    const t = await db.addTask(input.texto, input.prioridad || 5, input.estado || 'todo');
    return `Tarea agregada (ID ${t.id}): "${t.text}" — Prioridad ${t.priority}, ${STATUS_LABEL[t.status]}.`;
  }

  if (name === 'editar_tarea') {
    let id = input.id;
    if (!id && input.buscar) {
      const found = await db.findTask(input.buscar);
      if (!found.length) return `No encontré ninguna tarea que contenga "${input.buscar}".`;
      if (found.length > 1) return `Encontré varias tareas:\n` + found.map(t => `• [${t.id}] ${t.text}`).join('\n') + `\nIndica el ID para ser más preciso.`;
      id = found[0].id;
    }
    if (!id) return 'Necesito el ID o un texto de búsqueda para editar.';

    const fields = {};
    if (input.nuevo_texto)     fields.text     = input.nuevo_texto;
    if (input.nuevo_estado)    fields.status   = input.nuevo_estado;
    if (input.nueva_prioridad) fields.priority = input.nueva_prioridad;

    const updated = await db.updateTask(id, fields);
    if (!updated) return `No encontré la tarea con ID ${id}.`;
    return `Tarea [${updated.id}] actualizada: "${updated.text}" — ${STATUS_LABEL[updated.status]}, Prioridad ${updated.priority}.`;
  }

  if (name === 'eliminar_tarea') {
    let id = input.id;
    if (!id && input.buscar) {
      const found = await db.findTask(input.buscar);
      if (!found.length) return `No encontré ninguna tarea que contenga "${input.buscar}".`;
      if (found.length > 1) return `Encontré varias tareas:\n` + found.map(t => `• [${t.id}] ${t.text}`).join('\n') + `\nIndica el ID para eliminar la correcta.`;
      id = found[0].id;
    }
    if (!id) return 'Necesito el ID o un texto de búsqueda para eliminar.';
    const ok = await db.deleteTask(id);
    return ok ? `Tarea [${id}] eliminada.` : `No encontré la tarea con ID ${id}.`;
  }

  return 'Herramienta desconocida.';
}

// ── Bucle del agente ──────────────────────────────────────────────────────
async function runAgent(userId, userMessage) {
  if (!history[userId]) history[userId] = [];

  history[userId].push({ role: 'user', content: userMessage });

  // Mantener máximo 20 mensajes por usuario para no acumular infinito
  if (history[userId].length > 20) history[userId] = history[userId].slice(-20);

  const messages = [...history[userId]];

  while (true) {
    const response = await claude.messages.create({
      model: 'claude-opus-4-5',
      max_tokens: 1024,
      system: `Eres un asistente amigable que ayuda a gestionar una lista de tareas (to-do list).
Puedes agregar, editar, eliminar y listar tareas usando las herramientas disponibles.
Habla siempre en español, sé conciso y amigable.
Cuando el usuario quiera hacer algo con una tarea, usa la herramienta apropiada.
Si el usuario busca una tarea por descripción y hay varias coincidencias, pídele que sea más específico.
Los estados válidos son: todo (por hacer), progress (en progreso), done (hecho).`,
      tools: TOOLS,
      messages
    });

    // Si Claude termina normalmente (sin tool_use)
    if (response.stop_reason === 'end_turn') {
      const text = response.content.find(b => b.type === 'text')?.text || '...';
      history[userId].push({ role: 'assistant', content: response.content });
      return text;
    }

    // Si Claude quiere usar una herramienta
    if (response.stop_reason === 'tool_use') {
      history[userId].push({ role: 'assistant', content: response.content });
      messages.push({ role: 'assistant', content: response.content });

      const toolResults = [];
      for (const block of response.content) {
        if (block.type === 'tool_use') {
          console.log(`[tool] ${block.name}`, block.input);
          const result = await runTool(block.name, block.input);
          toolResults.push({
            type: 'tool_result',
            tool_use_id: block.id,
            content: result
          });
        }
      }

      const toolResultMsg = { role: 'user', content: toolResults };
      history[userId].push(toolResultMsg);
      messages.push(toolResultMsg);
      // continúa el loop → Claude procesa los resultados y responde
    }
  }
}

// ── Handlers de Telegram ──────────────────────────────────────────────────
bot.onText(/\/start/, (msg) => {
  bot.sendMessage(msg.chat.id,
    `¡Hola! 👋 Soy tu asistente de tareas.\n\n` +
    `Puedes decirme cosas como:\n` +
    `• "Agrega comprar leche con prioridad 8"\n` +
    `• "¿Qué tengo pendiente?"\n` +
    `• "Marca el informe como hecho"\n` +
    `• "Elimina la tarea de llamar al dentista"\n\n` +
    `¿Qué hacemos hoy?`
  );
});

bot.onText(/\/lista/, async (msg) => {
  try {
    await bot.sendChatAction(msg.chat.id, 'typing');
    const reply = await runAgent(msg.chat.id, 'Lista todas mis tareas');
    bot.sendMessage(msg.chat.id, reply);
  } catch (e) {
    console.error(e);
    bot.sendMessage(msg.chat.id, 'Hubo un error. Inténtalo de nuevo.');
  }
});

bot.on('message', async (msg) => {
  if (!msg.text || msg.text.startsWith('/')) return;
  try {
    await bot.sendChatAction(msg.chat.id, 'typing');
    const reply = await runAgent(msg.chat.id, msg.text);
    bot.sendMessage(msg.chat.id, reply);
  } catch (e) {
    console.error(e);
    bot.sendMessage(msg.chat.id, 'Hubo un error al procesar tu mensaje. Inténtalo de nuevo.');
  }
});

// ── Arranque ──────────────────────────────────────────────────────────────
(async () => {
  await db.initDB();
  console.log('Bot activo y escuchando...');
})();
