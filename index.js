const express = require('express');
const cors = require('cors');
const pool = require('./db'); 
const app = express();
app.use(cors());
app.use(express.json());

const PORT = process.env.PORT || 3000;

/**
 * 🧮 Función auxiliar: Calcular edad
 */
function calcularEdad(fechaNacimiento) {
    const hoy = new Date();
    const nacimiento = new Date(fechaNacimiento);
    let edad = hoy.getFullYear() - nacimiento.getFullYear();
    const mes = hoy.getMonth() - nacimiento.getMonth();
    if (mes < 0 || (mes === 0 && hoy.getDate() < nacimiento.getDate())) {
        edad--;
    }
    return edad;
}

async function procesarEvaluacionAutomatica(solicitudId, datosBeneficiario, tipoBeneficio) {
    // Simular procesamiento asíncrono (3-6 segundos) como pide el requerimiento
    const delay = Math.floor(Math.random() * 3000) + 3000;

    setTimeout(async () => {
        try {
            console.log(`Iniciando evaluación para Solicitud ID: ${solicitudId}...`);

            
            const reglas = [
                { nombre: 'Ingresos <= 1M', condicion: datosBeneficiario.IngresosMensuales <= 1000000, puntos: 30 },
                { nombre: 'Ingresos 1M - 2M', condicion: datosBeneficiario.IngresosMensuales > 1000000 && datosBeneficiario.IngresosMensuales <= 2000000, puntos: 15 },
                { nombre: 'Estrato <= 2', condicion: datosBeneficiario.Estrato <= 2, puntos: 25 },
                { nombre: 'Núcleo >= 4', condicion: datosBeneficiario.NucleoFamiliar >= 4, puntos: 20 },
                { nombre: 'Edad > 60', condicion: calcularEdad(datosBeneficiario.FechaNacimiento) > 60, puntos: 15 },
                { nombre: 'Vivienda Rural/Estrato bajo', condicion: tipoBeneficio === 'Vivienda' && datosBeneficiario.Estrato <= 2, puntos: 10 }
            ];

            let score = 0;
            let detallesMotivo = [];

            for (let i = 0; i < reglas.length; i++) {
                if (reglas[i].condicion) {
                    score += reglas[i].puntos;
                    detallesMotivo.push(`[✔] ${reglas[i].nombre} (+${reglas[i].puntos})`);
                } else {
                    detallesMotivo.push(`[✖] ${reglas[i].nombre}`);
                }
            }

            // 2. Determinar estado final
            let estadoFinal = '';
            if (score >= 60) estadoFinal = 'Aprobado';
            else if (score >= 30) estadoFinal = 'En revisión';
            else estadoFinal = 'Rechazado';

            // 3. Actualizar base de datos
            await pool.query(`
                UPDATE Solicitudes_Beneficio
                SET Estado = ?, 
                    Procesado = true, 
                    ScoreElegibilidad = ?, 
                    MotivoDecision = ?, 
                    FechaRespuesta = NOW()
                WHERE IdSolicitud = ?
            `, [estadoFinal, score, detallesMotivo.join(' | '), solicitudId]);

            console.log(`✅ Evaluación finalizada para Solicitud ${solicitudId}: ${estadoFinal}`);

        } catch (error) {
            console.error('❌ Error en el motor de reglas:', error);
            // Si falla, podrías incrementar NumReintentos aquí
            await pool.query('UPDATE Solicitudes_Beneficio SET NumReintentos = NumReintentos + 1 WHERE IdSolicitud = ?', [solicitudId]);
        }
    }, delay);
}

/**
 * 🧾 1. REGISTRO DE SOLICITUD (POST /api/solicitudes)
 * Implementa lógica de Flujo A (Folio) y dispara Flujo B (Evaluación)
 */
app.post('/api/solicitudes', async (req, res) => {
    try {
        const { NumeroDocumento, TipoBeneficio } = req.body;

        if (!NumeroDocumento || !TipoBeneficio) {
            return res.status(400).json({ error: 'Datos incompletos' });
        }

        // Obtener datos del beneficiario para el motor de reglas
        const [beneficiarios] = await pool.query('SELECT * FROM Beneficiarios_DB WHERE NumeroDocumento = ?', [NumeroDocumento]);

        if (beneficiarios.length === 0) {
            return res.status(404).json({ error: 'Beneficiario no encontrado en la DB' });
        }

        const b = beneficiarios[0];

        // 1. Crear registro inicial
        const [result] = await pool.query(`
            INSERT INTO Solicitudes_Beneficio 
            (IdBeneficiario, TipoBeneficio, Estado, Procesado)
            VALUES (?, ?, 'Pendiente', false)
        `, [b.IdBeneficiario, TipoBeneficio]);

        const solicitudId = result.insertId;

        // 2. Generar Folio Dinámico: SB-[AÑO]-[ID] (Requerimiento 3.1)
        const anioActual = new Date().getFullYear();
        const folioGenerado = `SB-${anioActual}-${solicitudId.toString().padStart(3, '0')}`;
        
        await pool.query('UPDATE Solicitudes_Beneficio SET Folio = ? WHERE IdSolicitud = ?', [folioGenerado, solicitudId]);

        // 3. Responder al Frontend inmediatamente para no bloquear la interfaz
        res.status(201).json({
            solicitudId,
            folio: folioGenerado,
            mensaje: 'Solicitud recibida y en proceso de análisis'
        });

        // 4. Disparar proceso de evaluación en "background"
        procesarEvaluacionAutomatica(solicitudId, b, TipoBeneficio);

    } catch (error) {
        console.error(error);
        res.status(500).json({ error: 'Error interno del servidor' });
    }
});

/**
 * 🔍 2. BUSCAR BENEFICIARIO (LOOKUP)
 */
app.get('/api/beneficiarios/:documento', async (req, res) => {
    try {
        const [rows] = await pool.query('SELECT * FROM Beneficiarios_DB WHERE NumeroDocumento = ?', [req.params.documento]);
        if (rows.length === 0) return res.status(404).json({ error: 'No existe' });
        res.json(rows[0]);
    } catch (error) {
        res.status(500).json({ error: 'Error en búsqueda' });
    }
});

/**
 * 📊 3. LISTAR PROCESADAS (PANTALLA 2)
 */
app.get('/api/solicitudes/procesadas', async (req, res) => {
    try {
        const [rows] = await pool.query(`
            SELECT s.*, b.NombreCompleto as Nombre,
            b.NumeroDocumento
            FROM Solicitudes_Beneficio s
            JOIN Beneficiarios_DB b ON s.IdBeneficiario = b.IdBeneficiario
            WHERE s.Procesado = true
            ORDER BY s.FechaRespuesta DESC
        `);
        res.json(rows);
    } catch (error) {
        res.status(500).json({ error: 'Error al obtener datos' });
    }
});

app.listen(PORT, () => {
    console.log(`🚀 Banco API corriendo en http://localhost:${PORT}`);
});