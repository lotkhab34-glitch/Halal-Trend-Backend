import 'dotenv/config';
import crypto from 'crypto';
import express from 'express';
import cors from 'cors';
import mongoose from 'mongoose';
import cron from 'node-cron';
import axios from 'axios';
import { GoogleGenerativeAI } from '@google/generative-ai';

const app = express();

// 🔹 เปิดรับ CORS พร้อมอนุญาต Header 'x-sync-pin' สำหรับระบบ Cloud Sync (Guest Mode + PIN)
const FRONTEND_URL = (process.env.FRONTEND_URL || '').trim().replace(/\/+$/, '');
app.use(cors({
    origin: FRONTEND_URL || '*',
    methods: ['GET', 'POST', 'PUT', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'x-sync-pin']
}));
app.use(express.json({ limit: '1mb' }));

// 🛡️ ตัวแปรลับจาก Render Environment Variables
const MONGODB_URI = (process.env.MONGODB_URI || '').trim();
const ALPHA_VANTAGE_API_KEY = (process.env.ALPHA_VANTAGE_API_KEY || '').trim();
const GEMINI_API_KEY = (process.env.GEMINI_API_KEY || '').trim();
const SYNC_PIN = (process.env.SYNC_PIN || '').trim();

// 📲 แยกช่องแจ้งเตือน Telegram 2 บอท (หากไม่ตั้งแยก ระบบจะใช้ TELEGRAM_TOKEN / TELEGRAM_CHAT_ID เป็นค่าหลักให้เอง)
const DEFAULT_TG_TOKEN = (process.env.TELEGRAM_TOKEN || '').trim();
const DEFAULT_TG_CHAT = (process.env.TELEGRAM_CHAT_ID || '').trim();

const TG_CHANNELS = {
    RSI: {
        token: (process.env.TELEGRAM_RSI_TOKEN || DEFAULT_TG_TOKEN).trim(),
        chatId: (process.env.TELEGRAM_RSI_CHAT_ID || DEFAULT_TG_CHAT).trim()
    },
    TREND: {
        token: (process.env.TELEGRAM_TREND_TOKEN || DEFAULT_TG_TOKEN).trim(),
        chatId: (process.env.TELEGRAM_TREND_CHAT_ID || DEFAULT_TG_CHAT).trim()
    }
};

// 🤖 Smart Model Fallback: ลอง gemini-3.0-flash ก่อน หากติด 404 จะสลับไป gemini-2.5-flash และจำไว้ใช้ต่อทันที
const GEMINI_MODELS = ['gemini-3.0-flash', 'gemini-2.5-flash'];
let activeGeminiModel = null;

// 🔹 เชื่อมต่อ MongoDB (เก็บสถานะเทรนด์ บทวิเคราะห์ AI และพอร์ตซิงค์ข้ามเครื่องถาวร)
let isDbConnected = false;
if (MONGODB_URI) {
    mongoose.connection.on('connected', () => { isDbConnected = true; });
    mongoose.connection.on('disconnected', () => { isDbConnected = false; });

    mongoose.connect(MONGODB_URI)
        .then(() => {
            isDbConnected = true;
            console.log('✅ เชื่อมต่อ MongoDB สำเร็จ!');
        })
        .catch(err => console.error('❌ เชื่อมต่อ MongoDB ล้มเหลว (ระบบจะทำงานต่อด้วยโหมดความจำชั่วคราว):', err.message));
} else {
    console.log('ℹ️ ไม่พบ MONGODB_URI — ระบบจะทำงานด้วยโหมดความจำชั่วคราว');
}

const stockSchema = new mongoose.Schema({
    symbol: { type: String, unique: true },
    trend: String,
    aiSummary: String,
    aiBusiness: String,
    aiRisk: String,
    aiUpdatedAt: Number
});
const Stock = mongoose.model('Stock', stockSchema);

// ☁️ โครงสร้างตารางเก็บพอร์ตส่วนตัวสำหรับซิงค์ข้ามอุปกรณ์ (คอม / iPad / มือถือ)
const userPortfolioSchema = new mongoose.Schema({
    ownerKey: { type: String, unique: true, default: 'primary' },
    portfolio: { type: mongoose.Schema.Types.Mixed, default: {} },
    holdings: { type: mongoose.Schema.Types.Mixed, default: {} },
    favorites: { type: [String], default: [] },
    purificationLogs: { type: [mongoose.Schema.Types.Mixed], default: [] },
    updatedAt: { type: Number, default: 0 }
}, { minimize: false });
const UserPortfolio = mongoose.model('UserPortfolio', userPortfolioSchema);

// 🔐 ระบบตรวจรหัส PIN + กันเดารหัสซ้ำ (Rate Limit 10 ครั้ง / 15 นาทีต่อ IP)
const pinFailTracker = new Map();
const PIN_MAX_FAILS = 10;
const PIN_WINDOW_MS = 15 * 60 * 1000;

function safeComparePin(inputPin, expectedPin) {
    const a = Buffer.from(String(inputPin || ''), 'utf8');
    const b = Buffer.from(String(expectedPin || ''), 'utf8');
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
}

function getClientIp(req) {
    const forwarded = req.headers['x-forwarded-for'];
    if (typeof forwarded === 'string' && forwarded.trim()) {
        return forwarded.split(',')[0].trim();
    }
    return req.socket?.remoteAddress || 'unknown';
}

function requireSyncPin(req, res, next) {
    if (!SYNC_PIN) {
        return res.status(503).json({
            ok: false,
            error: 'ยังไม่ได้ตั้งค่า SYNC_PIN ใน Render Environment Variables'
        });
    }

    const ip = getClientIp(req);
    const now = Date.now();
    const record = pinFailTracker.get(ip);

    if (record && now < record.resetAt && record.count >= PIN_MAX_FAILS) {
        const waitMin = Math.ceil((record.resetAt - now) / 60000);
        return res.status(429).json({
            ok: false,
            error: `กรอกรหัส PIN ผิดหลายครั้ง กรุณารอ ${waitMin} นาทีแล้วลองใหม่`
        });
    }

    const providedPin = String(req.headers['x-sync-pin'] || '').trim();
    if (!providedPin || !safeComparePin(providedPin, SYNC_PIN)) {
        const nextCount = (record && now < record.resetAt) ? record.count + 1 : 1;
        pinFailTracker.set(ip, {
            count: nextCount,
            resetAt: (record && now < record.resetAt) ? record.resetAt : now + PIN_WINDOW_MS
        });
        return res.status(401).json({
            ok: false,
            error: 'รหัส PIN ไม่ถูกต้อง'
        });
    }

    pinFailTracker.delete(ip);
    next();
}

// 🌎 ตะกร้าหุ้นรวม 36 บริษัท (BDS-Free & Global Megatrends: US 25 ตัว + TH 11 ตัว)
const WATCHLIST = [
    // 🇺🇸 หุ้นสหรัฐอเมริกา เมกะเทรนด์โลก และ ETF ฮาลาล (25 ตัว)
    'HLAL', 'SPUS', 'SPSK', 'UMMA',
    'TSM', 'ASML', 'ANET', 'LRCX', 'AVGO', 'TSLA', 'AMD', 'PWR',
    'ADBE', 'CRM', 'ISRG', 'PCOR', 'CRWD', 'NOW', 'SNPS', 'MELI',
    'FSLR', 'JNJ', 'TXN', 'LLY', 'NVO',
    // 🇹🇭 หุ้นไทย (Thai SET Market - 11 ตัว)
    'DELTA.BK', 'HANA.BK', 'KCE.BK', 'ADVANC.BK',
    'BH.BK', 'BDMS.BK', 'MEGA.BK',
    'PTTEP.BK', 'AOT.BK', 'HMPRO.BK', 'GULF.BK'
];

// 🛡️ ฐานข้อมูลงบการเงิน ธุรกิจ ความเสี่ยงฮาลาล และปัจจัยจับตาสำรองครบทั้ง 36 บริษัท
const FINANCIAL_FALLBACK = {
    'HLAL':      { name: 'Wahed FTSE USA Shariah ETF', debtM: 0, assetsM: 580, ratio: '0.0', business: 'กองทุน ETF ลงทุนในหุ้นสหรัฐฯ ขนาดใหญ่และกลางที่ผ่านเกณฑ์ชะรีอะฮ์', risk: 'ไม่มีความเสี่ยงด้านหนี้สินดอกเบี้ย คัดกรองตามมาตรฐานฮาลาลแล้ว', focus: 'กระแสเงินทุนไหลเข้าหุ้นเทคโนโลยีและสุขภาพขนาดใหญ่ในสหรัฐฯ ที่ผ่านเกณฑ์ฮาลาล' },
    'SPUS':      { name: 'SP Funds S&P 500 Shariah ETF', debtM: 0, assetsM: 920, ratio: '0.0', business: 'กองทุน ETF อ้างอิงดัชนี S&P 500 เฉพาะบริษัทที่ผ่านเกณฑ์ศาสนาอิสลาม', risk: 'คัดกรองหุ้นที่มีหนี้สินต่ำกว่า 33% และไร้ธุรกิจต้องห้ามตามหลักชะรีอะฮ์', focus: 'ทิศทางดัชนี S&P 500 กลุ่มหุ้นเติบโตและเทคโนโลยีที่ปลอดหนี้ดอกเบี้ยสูง' },
    'SPSK':      { name: 'SP Funds Dow Jones Global Sukuk ETF', debtM: 0, assetsM: 240, ratio: '0.0', business: 'กองทุน ETF ลงทุนในตราสารศุกูก (Sukuk) หรือพันธบัตรอิสลามระดับโลก', risk: 'ออกแบบตามโครงสร้างการเงินอิสลาม ปราศจากดอกเบี้ยริบา ผ่านเกณฑ์ฮาลาล 100%', focus: 'ทิศทางอัตราผลตอบแทนพันธบัตรอิสลาม (Sukuk) และนโยบายดอกเบี้ยของเฟด' },
    'UMMA':      { name: 'Wahed Dow Jones Islamic World ETF', debtM: 0, assetsM: 110, ratio: '0.0', business: 'กองทุน ETF ลงทุนในหุ้นฮาลาลชั้นนำทั่วโลกนอกสหรัฐฯ (ยุโรปและเอเชียแปซิฟิก)', risk: 'ผ่านการคัดกรองตามเกณฑ์ชะรีอะฮ์และจำกัดสัดส่วนหนี้สินไม่เกิน 33%', focus: 'แนวโน้มตลาดหุ้นฮาลาลทั่วโลกนอกสหรัฐฯ ทั้งในยุโรปและเอเชียแปซิฟิก' },
    'TSM':       { name: 'Taiwan Semiconductor (TSMC)', debtM: 58000, assetsM: 910000, ratio: '6.4', business: 'โรงงานรับจ้างผลิตชิปเซมิคอนดักเตอร์และชิป AI อันดับ 1 ของโลกจากไต้หวัน', risk: 'หนี้สินต่ำเพียง 6.4% รายได้จากการผลิตฮาร์ดแวร์ชิปต้นน้ำ ผ่านเกณฑ์ฮาลาล', focus: 'ยอดคำสั่งซื้อชิป AI ระดับ 3nm/2nm และกำลังการผลิต CoWoS สำหรับ Data Center' },
    'ASML':      { name: 'ASML Holding N.V.', debtM: 4900, assetsM: 355000, ratio: '1.4', business: 'ผู้ผูกขาดการผลิตเครื่องฉายแสงลิโทกราฟี (EUV) สำหรับผลิตชิปขั้นสูงรายเดียวในโลก', risk: 'หนี้สินต่อมูลค่าตลาดต่ำมาก (1.4%) ธุรกิจเครื่องจักรผลิตชิปผ่านเกณฑ์ฮาลาลชัดเจน', focus: 'ยอดคำสั่งซื้อเครื่องฉายแสงชิป EUV และ High-NA EUV จากโรงงานผลิตชิปทั่วโลก' },
    'ANET':      { name: 'Arista Networks Inc.', debtM: 0, assetsM: 118000, ratio: '0.0', business: 'ผู้นำด้านสวิตช์เครือข่ายความเร็วสูงและซอฟต์แวร์ระบบคลาวด์สำหรับ AI Data Center', risk: 'บริษัทไร้หนี้สินที่มีดอกเบี้ย (0.0%) งบการเงินคลีนและผ่านเกณฑ์ฮาลาล 100%', focus: 'การขยายตัวของระบบเครือข่าย Cloud Switching ความเร็วสูงสำหรับคลัสเตอร์ AI' },
    'LRCX':      { name: 'Lam Research Corporation', debtM: 5000, assetsM: 105000, ratio: '4.8', business: 'ผู้ผลิตเครื่องจักรและอุปกรณ์กระบวนการผลิตแผ่นเวเฟอร์เซมิคอนดักเตอร์ระดับโลก', risk: 'รายได้หลักจากการขายเครื่องจักรอุตสาหกรรมเทคโนโลยี หนี้สินต่ำเพียง 4.8%', focus: 'ความต้องการเครื่องจักรผลิตเวเฟอร์และหน่วยความจำความเร็วสูง HBM สำหรับ AI' },
    'AVGO':      { name: 'Broadcom Inc.', debtM: 67500, assetsM: 810000, ratio: '8.3', business: 'ออกแบบและผลิตชิปเครือข่าย AI (Custom AI Accelerators) และซอฟต์แวร์องค์กร', risk: 'ธุรกิจชิปและซอฟต์แวร์ไม่ขัดหลักศาสนา หนี้สินราว 8.3% ต่ำกว่าเกณฑ์ 33%', focus: 'ความต้องการชิปเครือข่าย AI ขั้นสูงและรายได้ซอฟต์แวร์โครงสร้างพื้นฐานองค์กร' },
    'TSLA':      { name: 'Tesla Inc.', debtM: 12700, assetsM: 1020000, ratio: '1.2', business: 'ผลิตรถยนต์ไฟฟ้า (EV) ระบบกักเก็บพลังงานแบตเตอรี่ และเทคโนโลยีขับเคลื่อนอัตโนมัติ', risk: 'หนี้สินต่ำมาก (1.2%) มีบริการสินเชื่อรถยนต์บางส่วนแต่สัดส่วนไม่เกินเกณฑ์', focus: 'ยอดส่งมอบรถยนต์ไฟฟ้ารายไตรมาส ระบบกักเก็บพลังงาน Megapack และ FSD' },
    'AMD':       { name: 'Advanced Micro Devices', debtM: 2470, assetsM: 248000, ratio: '1.0', business: 'ออกแบบและผลิตชิปประมวลผล CPU, GPU และชิป AI สำหรับ Data Center', risk: 'หนี้สินต่ำเพียง 1.0% รายได้จากการขายฮาร์ดแวร์และเซมิคอนดักเตอร์เป็นฮาลาล', focus: 'การชิงส่วนแบ่งตลาดชิป AI ตระกูล Instinct MI และซีพียูเซิร์ฟเวอร์ EPYC' },
    'PWR':       { name: 'Quanta Services Inc.', debtM: 4200, assetsM: 45500, ratio: '9.2', business: 'ออกแบบและก่อสร้างโครงสร้างพื้นฐานด้านพลังงาน สายส่งไฟฟ้า และพลังงานหมุนเวียน', risk: 'ธุรกิจวิศวกรรมโครงสร้างพื้นฐานและพลังงานสะอาดเป็นฮาลาล หนี้สิน 9.2%', focus: 'เม็ดเงินลงทุนโครงข่ายสายส่งไฟฟ้า (Power Grid) เพื่อรองรับ AI Data Center' },
    'ADBE':      { name: 'Adobe Inc.', debtM: 5600, assetsM: 215000, ratio: '2.6', business: 'ผู้พัฒนาซอฟต์แวร์สร้างสรรค์ระดับโลก เช่น Photoshop, Illustrator และ Acrobat', risk: 'รายได้หลักจากระบบสมาชิก Creative Cloud งบการเงินแข็งแกร่งและหนี้ต่ำมาก', focus: 'การสร้างรายได้จากฟีเจอร์ Generative AI (Firefly) บนแพลตฟอร์ม Creative Cloud' },
    'CRM':       { name: 'Salesforce Inc.', debtM: 11800, assetsM: 285000, ratio: '4.1', business: 'ผู้นำซอฟต์แวร์บริหารความสัมพันธ์ลูกค้า (CRM) บนระบบคลาวด์สำหรับองค์กร', risk: 'สัดส่วนหนี้สินราว 4.1% ต่ำกว่าเพดาน 33% อย่างปลอดภัย ธุรกิจหลักฮาลาล', focus: 'การเติบโตของแพลตฟอร์ม Agentforce AI และการเพิ่มอัตรากำไรจากการดำเนินงาน' },
    'ISRG':      { name: 'Intuitive Surgical Inc.', debtM: 0, assetsM: 185000, ratio: '0.0', business: 'ผู้นำระดับโลกด้านหุ่นยนต์ช่วยผ่าตัดอัจฉริยะ (Da Vinci) และอุปกรณ์การแพทย์', risk: 'ไร้หนี้สินที่มีดอกเบี้ย (0.0%) ธุรกิจนวัตกรรมการแพทย์ ผ่านเกณฑ์ฮาลาล 100%', focus: 'ยอดติดตั้งหุ่นยนต์ช่วยผ่าตัด Da Vinci 5 และจำนวนเคสการผ่าตัดทั่วโลก' },
    'PCOR':      { name: 'Procore Technologies Inc.', debtM: 92, assetsM: 10800, ratio: '0.9', business: 'พัฒนาซอฟต์แวร์ระบบคลาวด์สำหรับบริหารจัดการงานก่อสร้างครบวงจร', risk: 'รายได้มาจากค่าสมาชิกซอฟต์แวร์ (SaaS) หนี้สินต่ำมาก ไม่มีความเสี่ยงต้องห้าม', focus: 'การขยายฐานลูกค้าบริษัทรับเหมาก่อสร้างรายใหญ่และอัตราการต่ออายุสมาชิก' },
    'CRWD':      { name: 'CrowdStrike Holdings Inc.', debtM: 790, assetsM: 88000, ratio: '0.9', business: 'ผู้นำด้านซอฟต์แวร์ความปลอดภัยไซเบอร์บนระบบคลาวด์ (Falcon Platform)', risk: 'รายได้จากค่าสมาชิกบริการความปลอดภัยไซเบอร์ หนี้สินต่ำมาก (0.9%)', focus: 'การเติบโตของรายได้ประจำรายปี (ARR) ด้านความปลอดภัยไซเบอร์บนคลาวด์' },
    'NOW':       { name: 'ServiceNow Inc.', debtM: 2300, assetsM: 205000, ratio: '1.1', business: 'พัฒนาแพลตฟอร์มคลาวด์และ AI สำหรับจัดการเวิร์กโฟลว์อัตโนมัติระดับองค์กร', risk: 'ธุรกิจซอฟต์แวร์องค์กร (Enterprise SaaS) ฮาลาลชัดเจน หนี้สินเพียง 1.1%', focus: 'ยอดสัญญาระบบจัดการเวิร์กโฟลว์อัตโนมัติและแพ็กเกจ Now Assist AI' },
    'SNPS':      { name: 'Synopsys Inc.', debtM: 710, assetsM: 82000, ratio: '0.9', business: 'ผู้นำระดับโลกด้านซอฟต์แวร์ออกแบบชิปเซมิคอนดักเตอร์ (EDA)', risk: 'รายได้จากซอฟต์แวร์วิศวกรรมออกแบบชิป หนี้สินต่ำมากเพียง 0.9%', focus: 'ความต้องการซอฟต์แวร์ออกแบบชิป (EDA) ที่เพิ่มขึ้นตามความซับซ้อนของชิป AI' },
    'MELI':      { name: 'MercadoLibre Inc.', debtM: 6800, assetsM: 102000, ratio: '6.7', business: 'ผู้นำแพลตฟอร์มอีคอมเมิร์ซและระบบชำระเงินดิจิทัลในภูมิภาคละตินอเมริกา', risk: 'หนี้สินราว 6.7% ต่ำกว่าเกณฑ์ 33% แต่มีบริการสินเชื่อดิจิทัลบางส่วน ควรทำ Purification', focus: 'ยอดขายอีคอมเมิร์ซและการเติบโตของธุรกรรมการเงินดิจิทัลในละตินอเมริกา' },
    'FSLR':      { name: 'First Solar Inc.', debtM: 620, assetsM: 24000, ratio: '2.6', business: 'ผู้ผลิตแผงโซลาร์เซลล์เทคโนโลยี Thin-Film ชั้นนำสำหรับโรงไฟฟ้าพลังงานแสงอาทิตย์', risk: 'หนี้สินต่ำมากเพียง 2.6% ธุรกิจพลังงานสะอาดเป็นมิตรต่อสิ่งแวดล้อมและฮาลาล', focus: 'ยอดคำสั่งซื้อแผงโซลาร์เซลล์ระดับอุตสาหกรรมสำหรับโรงไฟฟ้าและ Data Center' },
    'JNJ':       { name: 'Johnson & Johnson', debtM: 36500, assetsM: 378000, ratio: '9.7', business: 'ผู้นำด้านเวชภัณฑ์ยารักษาโรคและเครื่องมือแพทย์ระดับโลก (MedTech)', risk: 'หนี้สินต่อมูลค่าตลาดราว 9.7% ต่ำกว่าเกณฑ์ 33% ธุรกิจหลักอยู่ในหมวดการแพทย์', focus: 'ยอดขายกลุ่มยารักษาโรคมะเร็ง/ภูมิคุ้มกัน และการเติบโตของอุปกรณ์ MedTech' },
    'TXN':       { name: 'Texas Instruments Inc.', debtM: 14100, assetsM: 178000, ratio: '7.9', business: 'ผลิตชิปอนาล็อกและเซมิคอนดักเตอร์สำหรับอุตสาหกรรมยานยนต์และอิเล็กทรอนิกส์', risk: 'สัดส่วนหนี้สิน 7.9% อยู่ในโซนปลอดภัย รายได้จากการผลิตชิ้นส่วนอิเล็กทรอนิกส์', focus: 'วัฏจักรการฟื้นตัวของคำสั่งซื้อชิปอนาล็อกในกลุ่มอุตสาหกรรมและยานยนต์' },
    'LLY':       { name: 'Eli Lilly and Company', debtM: 31200, assetsM: 760000, ratio: '4.1', business: 'วิจัยและผลิตยาแผนปัจจุบันระดับโลก โดดเด่นด้านยาเบาหวาน ลดน้ำหนัก และมะเร็ง', risk: 'ธุรกิจเวชภัณฑ์เป็นประโยชน์ต่อสุขภาพ สัดส่วนหนี้สินต่ำเพียง 4.1%', focus: 'กำลังการผลิตและยอดขายกลุ่มยารักษาโรคเบาหวาน/ลดน้ำหนัก Mounjaro และ Zepbound' },
    'NVO':       { name: 'Novo Nordisk A/S', debtM: 15200, assetsM: 480000, ratio: '3.2', business: 'บริษัทยาชั้นนำจากเดนมาร์ก ผู้นำด้านยารักษาโรคเบาหวานและลดน้ำหนัก GLP-1', risk: 'ธุรกิจการแพทย์และเวชภัณฑ์ช่วยดูแลสุขภาพ หนี้สินต่ำเพียง 3.2% ผ่านเกณฑ์ฮาลาล', focus: 'การขยายตลาดยาลดน้ำหนักและเบาหวานตระกูล GLP-1 (Ozempic / Wegovy) ทั่วโลก' },
    'DELTA.BK':  { name: 'Delta Electronics (Thailand)', debtM: 4200, assetsM: 1620000, ratio: '0.3', business: 'ผลิตและส่งออกชิ้นส่วนอิเล็กทรอนิกส์ ระบบจัดการพลังงานสำหรับ Data Center และ EV', risk: 'งบการเงินแข็งแกร่งมาก หนี้สินเพียง 0.3% ธุรกิจเทคโนโลยีสะอาดผ่านเกณฑ์ฮาลาล', focus: 'คำสั่งซื้อระบบจัดการพลังงานสำหรับ AI Server และชิ้นส่วนยานยนต์ไฟฟ้า' },
    'HANA.BK':   { name: 'Hana Microelectronics PCL', debtM: 1800, assetsM: 32000, ratio: '5.6', business: 'รับจ้างประกอบและทดสอบแผงวงจรไฟฟ้า (PCBA) และเซมิคอนดักเตอร์ส่งออก', risk: 'ธุรกิจผลิตชิ้นส่วนอิเล็กทรอนิกส์ผ่านเกณฑ์ฮาลาล หนี้สินต่ำเพียง 5.6%', focus: 'วัฏจักรคำสั่งซื้อชิ้นส่วนเซมิคอนดักเตอร์ สมาร์ทโฟน และทิศทางค่าเงินบาท' },
    'KCE.BK':    { name: 'KCE Electronics PCL', debtM: 3900, assetsM: 48000, ratio: '8.1', business: 'ผลิตและส่งออกแผ่นพิมพ์วงจรอิเล็กทรอนิกส์ (PCB) คุณภาพสูงสำหรับอุตสาหกรรมยานยนต์', risk: 'รายได้หลักจากการผลิตชิ้นส่วนอุตสาหกรรมยานยนต์ หนี้สินราว 8.1%', focus: 'ยอดส่งออกแผ่นพิมพ์วงจร PCB สำหรับยานยนต์และต้นทุนราคาทองแดง' },
    'ADVANC.BK': { name: 'Advanced Info Service PCL (AIS)', debtM: 124000, assetsM: 815000, ratio: '15.2', business: 'ผู้ให้บริการโครงข่ายโทรศัพท์เคลื่อนที่ 5G อินเทอร์เน็ตบ้าน AIS Fibre และดิจิทัล', risk: 'มีหนี้จากการลงทุนคลื่นความถี่ราว 15.2% แต่ยังต่ำกว่าเกณฑ์ 33% อย่างปลอดภัย', focus: 'การเติบโตของรายได้เฉลี่ยต่อเลขหมาย (ARPU) เน็ตบ้าน และธุรกิจ Data Center' },
    'BH.BK':     { name: 'Bumrungrad Hospital PCL', debtM: 320, assetsM: 158000, ratio: '0.2', business: 'โรงพยาบาลเอกชนระดับพรีเมียม รองรับผู้ป่วยไทยและต่างชาติ โดยเฉพาะตะวันออกกลาง', risk: 'แทบไม่มีหนี้สินที่มีดอกเบี้ยเลย (0.2%) และมีบริการรองรับผู้ป่วยมุสลิมครบวงจร', focus: 'จำนวนผู้ป่วยต่างชาติและตะวันออกกลางที่เข้ามารักษาโรคซับซ้อนอัตรากำไรสูง' },
    'BDMS.BK':   { name: 'Bangkok Dusit Medical Services', debtM: 18500, assetsM: 429000, ratio: '4.3', business: 'เครือข่ายโรงพยาบาลเอกชนขนาดใหญ่ที่สุดในไทย (รพ.กรุงเทพ, สมิติเวช, พญาไท)', risk: 'ธุรกิจการแพทย์ถูกต้องตามหลักศาสนา สัดส่วนหนี้สินต่ำมากเพียง 4.3%', focus: 'การเติบโตของจำนวนผู้ป่วยทั้งชาวไทยและต่างชาติ รวมถึงศูนย์การแพทย์เฉพาะทาง' },
    'MEGA.BK':   { name: 'Mega Lifesciences PCL', debtM: 650, assetsM: 34000, ratio: '1.9', business: 'ผลิตและจัดจำหน่ายผลิตภัณฑ์อาหารเสริม วิตามิน และเวชภัณฑ์ (Mega We Care)', risk: 'ธุรกิจดูแลสุขภาพและยา หนี้สินต่ำมากเพียง 1.9% ผ่านเกณฑ์ฮาลาลชัดเจน', focus: 'ยอดขายผลิตภัณฑ์อาหารเสริมและเวชภัณฑ์ในเอเชียตะวันออกเฉียงใต้และแอฟริกา' },
    'PTTEP.BK':  { name: 'PTT Exploration & Production', debtM: 108000, assetsM: 575000, ratio: '18.8', business: 'สำรวจและผลิตปิโตรเลียมและก๊าซธรรมชาติทั้งในประเทศไทยและต่างประเทศ', risk: 'ธุรกิจพลังงานต้นน้ำเป็นฮาลาล สัดส่วนหนี้สินราว 18.8% ต่ำกว่าเพดาน 33%', focus: 'ทิศทางราคาน้ำมันดิบตลาดโลกและปริมาณการผลิตก๊าซธรรมชาติในอ่าวไทย' },
    'AOT.BK':    { name: 'Airports of Thailand PCL', debtM: 58200, assetsM: 857000, ratio: '6.8', business: 'บริหารจัดการท่าอากาศยานหลัก 6 แห่งของไทย (สุวรรณภูมิ, ดอนเมือง, ภูเก็ต ฯลฯ)', risk: 'หนี้สินต่ำ (6.8%) แต่มีรายได้สัมปทานร้านค้าปลอดภาษี ควรทำ Purification เงินปันผล', focus: 'จำนวนเที่ยวบินและนักท่องเที่ยวต่างชาติที่เดินทางเข้าประเทศไทย' },
    'HMPRO.BK':  { name: 'Home Product Center PCL', debtM: 19800, assetsM: 132000, ratio: '15.0', business: 'ผู้นำธุรกิจค้าปลีกวัสดุก่อสร้าง สินค้าตกแต่งซ่อมแซมบ้าน (โฮมโปร)', risk: 'ธุรกิจค้าปลีกสินค้าของใช้ในบ้านไม่ขัดหลักศาสนา สัดส่วนหนี้สิน 15.0%', focus: 'ยอดขายสาขาเดิม (SSSG) กำลังซื้อภาคครัวเรือน และการขยายสาขา Hybrid' },
    'GULF.BK':   { name: 'Gulf Energy Development PCL', debtM: 285000, assetsM: 690000, ratio: '41.3', business: 'ผลิตไฟฟ้าจากก๊าซธรรมชาติ พลังงานหมุนเวียน โครงสร้างพื้นฐาน และดิจิทัล', risk: 'สัดส่วนหนี้สินจากโครงการโรงไฟฟ้าอยู่ที่ราว 41.3% ซึ่งเกินเพดาน 33%', focus: 'การเปิดดำเนินการโรงไฟฟ้าใหม่และการลงทุนโครงสร้างพื้นฐานดิจิทัล (หนี้เกิน 33%)' }
};

const rsiStates = {};
let cacheData = {};
let isReady = false;
let isUpdating = false;
let initProgress = 0;
let yahooCookie = '';
let yahooCrumb = '';

const delay = (ms) => new Promise(resolve => setTimeout(resolve, ms));

function isThaiStock(symbol) {
    return Boolean(symbol && symbol.toUpperCase().endsWith('.BK'));
}

// 📲 ส่งข้อความ Telegram แยกตามช่อง ('RSI' หรือ 'TREND')
async function sendTelegram(channel, text) {
    const cfg = TG_CHANNELS[channel] || TG_CHANNELS.TREND;
    if (!cfg || !cfg.token || !cfg.chatId) return;

    const url = `https://api.telegram.org/bot${cfg.token}/sendMessage`;
    try {
        await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ chat_id: cfg.chatId, text, parse_mode: 'HTML' }),
            signal: AbortSignal.timeout(10000)
        });
    } catch (error) {
        console.error(`❌ ส่งข้อความ Telegram (${channel}) พลาด:`, error.message);
    }
}

// 🧠 สร้างบทวิเคราะห์เทคนิค + ปัจจัยพื้นฐานสำรอง (ใช้เมื่อ AI ติดโควต้า)
function buildSmartFallbackSummary(symbol, trendState, price, ema50, ema200) {
    const info = FINANCIAL_FALLBACK[symbol];
    const curr = isThaiStock(symbol) ? '฿' : '$';
    const gap = ema200 > 0 ? (((ema50 - ema200) / ema200) * 100).toFixed(1) : '0.0';
    const focusText = info ? info.focus : 'ผลประกอบการรายไตรมาสและกระแสเงินทุนสถาบัน';

    if (trendState === 'UPTREND') {
        const stage = Number(gap) <= 3.0 ? 'เพิ่งตัดขึ้นต้นรอบ (Golden Cross)' : `เป็นขาขึ้นแข็งแกร่ง (EMA 50 สูงกว่า EMA 200 อยู่ +${gap}%)`;
        return `โครงสร้างกราฟ${stage} แนวรับสำคัญ EMA 50 ที่ ${curr}${ema50}\nปัจจัยจับตา: ${focusText}`;
    }
    const stage = Number(gap) >= -3.0 ? 'เริ่มส่งสัญญาณเตือนภัยตัดลง (Death Cross)' : `อยู่ในแนวโน้มขาลง (EMA 50 ต่ำกว่า EMA 200 อยู่ ${gap}%)`;
    return `โครงสร้างกราฟ${stage} ระวังแรงขายจนกว่าราคาจะกลับมายืนเหนือ ${curr}${ema50}\nปัจจัยจับตา: ${focusText}`;
}

// 🤖 เรียก Gemini AI ด้วยระบบ Smart Model Fallback
async function askGeminiWithFallback(prompt) {
    if (!GEMINI_API_KEY) return null;
    const genAI = new GoogleGenerativeAI(GEMINI_API_KEY);
    const candidateModels = activeGeminiModel
        ? [activeGeminiModel, ...GEMINI_MODELS.filter(m => m !== activeGeminiModel)]
        : GEMINI_MODELS;

    for (const modelName of candidateModels) {
        try {
            const model = genAI.getGenerativeModel({ model: modelName });
            const result = await model.generateContent(prompt);
            const text = result.response.text().trim();
            if (activeGeminiModel !== modelName) {
                activeGeminiModel = modelName;
                console.log(`🤖 เชื่อมต่อโมเดล AI สำเร็จ: ${modelName}`);
            }
            return text;
        } catch (e) {
            const errMsg = e.message || '';
            if (errMsg.includes('404') || errMsg.includes('no longer available') || errMsg.includes('not found')) {
                if (activeGeminiModel === modelName) activeGeminiModel = null;
                continue;
            }
            console.log(`ℹ️ AI ข้ามชั่วคราว (${errMsg})`);
            break;
        }
    }
    return null;
}

// 🧠 วิเคราะห์ครบในรอบเดียว: ข่าว + เทรนด์ EMA + ธุรกิจ + ความเสี่ยงฮาลาล
async function getUnifiedAIInsight(symbol, name, trendState, price, ema50, ema200) {
    const fb = FINANCIAL_FALLBACK[symbol];
    const resultObj = {
        aiSummary: buildSmartFallbackSummary(symbol, trendState, price, ema50, ema200),
        business: fb ? fb.business : 'ดำเนินธุรกิจหลักตามหมวดอุตสาหกรรมของบริษัทจดทะเบียน',
        halalRisk: fb ? fb.risk : 'ตรวจสอบสัดส่วนหนี้สินเทียบเกณฑ์มาตรฐาน AAOIFI ไม่เกิน 33%'
    };

    const isTH = isThaiStock(symbol);
    const curr = isTH ? '฿' : '$';
    const marketName = isTH ? 'ตลาดหลักทรัพย์แห่งประเทศไทย (SET)' : 'ตลาดหุ้นสหรัฐอเมริกา (US)';
    let newsText = '';

    // 1. ดึงข่าวสารล่าสุดจาก Alpha Vantage (เฉพาะหุ้นสหรัฐฯ)
    if (ALPHA_VANTAGE_API_KEY && !isTH) {
        try {
            const newsUrl = `https://www.alphavantage.co/query?function=NEWS_SENTIMENT&tickers=${symbol}&limit=3&apikey=${ALPHA_VANTAGE_API_KEY}`;
            const res = await axios.get(newsUrl, { timeout: 5000 });
            if (res.data?.feed?.length > 0) {
                newsText = res.data.feed.slice(0, 3).map(a => `- ${a.title}`).join('\n');
            }
        } catch (e) {}
    }

    // 2. ให้ Gemini สรุปทั้ง 3 ส่วนในคำขอเดียว (ประหยัดโควต้า API)
    const prompt = `
คุณคือนักวิเคราะห์หุ้นอิสลามสาย Trend Following โปรดวิเคราะห์หุ้น ${symbol} (${name}) ใน${marketName}:
- ราคาปัจจุบัน: ${curr}${price} | เทรนด์: ${trendState === 'UPTREND' ? 'ขาขึ้น (EMA50 > EMA200)' : 'ขาลง (EMA50 < EMA200)'} (EMA50: ${curr}${ema50}, EMA200: ${curr}${ema200})
- ข่าวล่าสุด: ${newsText || 'วิเคราะห์จากปัจจัยพื้นฐานและโครงสร้างกราฟ'}

ตอบให้กระชับที่สุด ห้ามใส่เครื่องหมาย * และห้ามเปลี่ยนคำนำหน้า:
สรุปเทรนด์: [สรุปเหตุผลเทรนด์และปัจจัยจับตา ไม่เกิน 2 บรรทัด]
ธุรกิจ: [บริษัททำธุรกิจอะไร รายได้หลักจากไหน ไม่เกิน 2 บรรทัด]
ความเสี่ยง: [ความเสี่ยงรายได้ต้องห้ามตามหลักอิสลาม เช่น ดอกเบี้ย อาวุธ แอลกอฮอล์ ไม่เกิน 2 บรรทัด]`;

    const aiText = await askGeminiWithFallback(prompt);
    if (aiText) {
        aiText.split('\n').forEach(line => {
            const clean = line.replace(/^[\s\-*•]+/, '').replace(/\*\*/g, '').trim();
            if (clean.startsWith('สรุปเทรนด์:')) resultObj.aiSummary = clean.replace('สรุปเทรนด์:', '').trim();
            if (clean.startsWith('ธุรกิจ:')) resultObj.business = clean.replace('ธุรกิจ:', '').trim();
            if (clean.startsWith('ความเสี่ยง:')) resultObj.halalRisk = clean.replace('ความเสี่ยง:', '').trim();
        });
    }

    return resultObj;
}

// 📊 สูตร RSI(14) มาตรฐาน Wilder's Smoothing (RMA) ตรงกับ TradingView
function calculateRSI(prices, period = 14) {
    if (!prices || prices.length <= period) return 50;
    let gains = 0, losses = 0;
    for (let i = 1; i <= period; i++) {
        const diff = prices[i] - prices[i - 1];
        if (diff >= 0) gains += diff;
        else losses -= diff;
    }
    let avgGain = gains / period;
    let avgLoss = losses / period;
    for (let i = period + 1; i < prices.length; i++) {
        const diff = prices[i] - prices[i - 1];
        avgGain = ((avgGain * (period - 1)) + (diff > 0 ? diff : 0)) / period;
        avgLoss = ((avgLoss * (period - 1)) + (diff < 0 ? -diff : 0)) / period;
    }
    if (avgLoss === 0) return avgGain === 0 ? 50 : 100;
    const rs = avgGain / avgLoss;
    return Math.round(100 - (100 / (1 + rs)));
}

function calculateEMA(prices, period) {
    if (!prices || prices.length < period) return prices && prices.length ? prices[prices.length - 1] : 0;
    const k = 2 / (period + 1);
    let ema = prices[0];
    for (let i = 1; i < prices.length; i++) {
        ema = (prices[i] * k) + (ema * (1 - k));
    }
    return Math.round(ema * 100) / 100;
}

function isMarketOpen(symbol) {
    const now = new Date();
    const day = now.getUTCDay();
    const time = now.getUTCHours() + (now.getUTCMinutes() / 60);
    if (day === 0 || day === 6) return false;

    if (isThaiStock(symbol)) {
        return (time >= 3.0 && time <= 5.5) || (time >= 7.0 && time <= 9.5);
    }
    return (time >= 13.5 && time < 21.0); // ครอบคลุมทั้ง EDT และ EST
}

function determineRsiState(rsi) {
    if (rsi <= 20) return 'STRONG_BUY';
    if (rsi <= 30) return 'BUY';
    if (rsi >= 80) return 'STRONG_SELL';
    if (rsi >= 70) return 'SELL';
    return 'NEUTRAL';
}

function determineTrendState(ema50, ema200) {
    if (ema50 === 0 || ema200 === 0) return 'UNKNOWN';
    return ema50 > ema200 ? 'UPTREND' : 'DOWNTREND';
}

async function getYahooAuth() {
    if (yahooCookie && yahooCrumb) return { cookie: yahooCookie, crumb: yahooCrumb };
    try {
        const headers = {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
            'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            'Accept-Language': 'en-US,en;q=0.5'
        };
        const resCookie = await fetch('https://fc.yahoo.com', { headers, signal: AbortSignal.timeout(8000) });
        const rawCookies = typeof resCookie.headers.getSetCookie === 'function'
            ? resCookie.headers.getSetCookie()
            : [resCookie.headers.get('set-cookie') || ''];
        const cleanCookie = rawCookies.map(c => c.split(';')[0]).filter(Boolean).join('; ');
        if (!cleanCookie) throw new Error('No Cookie');

        const resCrumb = await fetch('https://query2.finance.yahoo.com/v1/test/getcrumb', {
            headers: { ...headers, 'Cookie': cleanCookie },
            signal: AbortSignal.timeout(8000)
        });
        if (!resCrumb.ok) throw new Error('Crumb HTTP ' + resCrumb.status);
        const crumbStr = (await resCrumb.text()).trim();
        if (!crumbStr || crumbStr.length > 25 || crumbStr.includes('<html>') || crumbStr.includes('Too Many') || crumbStr.includes('{')) {
            throw new Error('Crumb blocked');
        }
        yahooCookie = cleanCookie;
        yahooCrumb = crumbStr;
        return { cookie: yahooCookie, crumb: yahooCrumb };
    } catch (e) {
        yahooCookie = '';
        yahooCrumb = '';
        return { cookie: '', crumb: '' };
    }
}

// 📡 ดึงกราฟย้อนหลัง 2 ปีครั้งเดียวต่อหุ้น คำนวณครบทั้ง EMA 50/200 + RSI(14) + แนวรับ/แนวต้าน 60 วัน + กราฟ 30 วัน
async function fetchUnifiedStockData(symbol) {
    const fallback = FINANCIAL_FALLBACK[symbol] || { name: symbol, debtM: 0, assetsM: 1000, ratio: '0.0' };
    const prevCached = cacheData[symbol];
    let currentPrice = 0, changePercent = 0, prices = [], chartSeries = [];
    let name = fallback.name;

    try {
        const chartUrl = `https://query1.finance.yahoo.com/v8/finance/chart/${symbol}?interval=1d&range=2y`;
        const chartRes = await fetch(chartUrl, {
            headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
            signal: AbortSignal.timeout(10000)
        });
        const chartData = await chartRes.json();
        const result = chartData?.chart?.result?.[0];
        if (!result) throw new Error('ไม่พบข้อมูลกราฟ');

        if (result.meta?.shortName || result.meta?.longName) {
            name = result.meta.shortName || result.meta.longName;
        }

        currentPrice = Math.round((result.meta.regularMarketPrice || 0) * 100) / 100;
        const timestamps = result.timestamp || [];
        const closes = result.indicators?.quote?.[0]?.close || [];
        const thirtyAgo = Date.now() - (30 * 24 * 60 * 60 * 1000);
        const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

        for (let i = 0; i < closes.length; i++) {
            if (closes[i] !== null && closes[i] !== undefined) {
                const rounded = Math.round(closes[i] * 100) / 100;
                prices.push(rounded);
                const date = new Date(timestamps[i] * 1000);
                if (date.getTime() >= thirtyAgo) {
                    chartSeries.push({
                        dateLabel: `${months[date.getMonth()]} ${date.getDate()}`,
                        t: `${months[date.getMonth()]} ${date.getDate()}`,
                        price: rounded
                    });
                }
            }
        }

        const prevDayClose = prices.length >= 2 ? prices[prices.length - 2] : (result.meta.regularMarketPreviousClose || currentPrice);
        changePercent = prevDayClose > 0 ? Math.round(((currentPrice - prevDayClose) / prevDayClose) * 10000) / 100 : 0;
    } catch (e) {
        console.log(`⚠️ ข้ามกราฟของ ${symbol}: ${e.message}`);
        if (prevCached && prevCached.price > 0) return prevCached;
    }

    let debtM = fallback.debtM;
    let assetsM = fallback.assetsM;
    let debtRatioStr = fallback.ratio;
    let isPass = Number(debtRatioStr) <= 33;

    try {
        const auth = await getYahooAuth();
        if (auth.crumb) {
            const finUrl = `https://query2.finance.yahoo.com/v10/finance/quoteSummary/${symbol}?modules=financialData,price&crumb=${encodeURIComponent(auth.crumb)}`;
            const finRes = await fetch(finUrl, {
                headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', 'Cookie': auth.cookie },
                signal: AbortSignal.timeout(8000)
            });
            if (finRes.ok) {
                const finData = await finRes.json();
                const finResult = finData?.quoteSummary?.result?.[0];
                if (finResult) {
                    name = finResult.price?.shortName || finResult.price?.longName || name;
                    const marketCap = finResult.price?.marketCap?.raw || 0;
                    const totalDebt = finResult.financialData?.totalDebt?.raw || 0;
                    if (marketCap > 0) {
                        const ratio = (totalDebt / marketCap) * 100;
                        isPass = ratio <= 33;
                        debtRatioStr = ratio.toFixed(1);
                        debtM = (totalDebt / 1000000).toFixed(0);
                        assetsM = (marketCap / 1000000).toFixed(0);
                    }
                }
            } else {
                yahooCookie = '';
                yahooCrumb = '';
            }
        }
    } catch (e) {}

    const recent60 = prices.slice(-60);
    const rsi = prices.length > 0 ? calculateRSI(prices) : 50;
    const ema20 = prices.length >= 20 ? calculateEMA(prices, 20) : 0;
    const ema50 = prices.length >= 50 ? calculateEMA(prices, 50) : 0;
    const ema200 = prices.length >= 200 ? calculateEMA(prices, 200) : 0;
    const trend = determineTrendState(ema50, ema200);
    const supportLevel = recent60.length > 0 ? Math.round(Math.min(...recent60) * 100) / 100 : 0;
    const resistanceLevel = recent60.length > 0 ? Math.round(Math.max(...recent60) * 100) / 100 : 0;
    const isSuperBuy = Boolean(isPass && trend === 'UPTREND' && rsi <= 35);
    const isTH = isThaiStock(symbol);

    return {
        symbol,
        name,
        market: isTH ? 'TH' : 'US',
        currency: isTH ? '฿' : '$',
        price: currentPrice,
        change: changePercent,
        chartSeries,
        historicalPrices: prices.slice(-120), // ส่งเฉพาะ 120 วันล่าสุดให้หน้าเว็บโหลดไว
        supportLevel,
        resistanceLevel,
        rsi,
        ema20,
        ema50,
        ema200,
        trend,
        isSuperBuy,
        debtRatio: debtRatioStr,
        totalDebt: debtM,
        totalAssets: assetsM,
        isHalal: isPass
    };
}

async function updateAllStocks() {
    if (isUpdating) return;
    isUpdating = true;
    console.log(`🔄 [All-in-One] เริ่มสแกน 36 หุ้น (EMA 50/200 + RSI Wilder's + งบฮาลาล)...`);

    const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
    const now = Date.now();

    try {
        for (let i = 0; i < WATCHLIST.length; i++) {
            const symbol = WATCHLIST[i];
            try {
                const data = await fetchUnifiedStockData(symbol);
                const flag = data.market === 'TH' ? '🇹🇭' : '🇺🇸';
                const curr = data.currency;

                // 🔹 โหลดประวัติจาก MongoDB (ถ้าเชื่อมต่ออยู่)
                let savedDoc = null;
                if (isDbConnected) {
                    savedDoc = await Stock.findOne({ symbol }).catch(() => null);
                }
                const prevTrend = savedDoc?.trend || cacheData[symbol]?.trend || null;
                let aiSummary = savedDoc?.aiSummary || cacheData[symbol]?.aiSummary || '';
                let aiBusiness = savedDoc?.aiBusiness || cacheData[symbol]?.aiInsight?.business || '';
                let aiRisk = savedDoc?.aiRisk || cacheData[symbol]?.aiInsight?.halalRisk || '';
                let aiUpdatedAt = savedDoc?.aiUpdatedAt || cacheData[symbol]?.aiInsight?.lastUpdated || 0;

                const trendChanged = Boolean(prevTrend && data.trend !== 'UNKNOWN' && data.trend !== prevTrend);
                const needAIRefresh = !aiSummary || !aiBusiness || (now - aiUpdatedAt > SEVEN_DAYS_MS);

                if (trendChanged || needAIRefresh) {
                    const ai = await getUnifiedAIInsight(symbol, data.name, data.trend, data.price, data.ema50, data.ema200);
                    aiSummary = ai.aiSummary;
                    aiBusiness = ai.business;
                    aiRisk = ai.halalRisk;
                    aiUpdatedAt = now;
                }

                data.aiSummary = aiSummary;
                data.aiInsight = { business: aiBusiness, halalRisk: aiRisk, lastUpdated: aiUpdatedAt };

                // 🔹 บันทึกลง MongoDB เมื่อมีการอัปเดต
                if (isDbConnected && data.trend !== 'UNKNOWN' && (trendChanged || needAIRefresh)) {
                    await Stock.updateOne(
                        { symbol },
                        { $set: { trend: data.trend, aiSummary, aiBusiness, aiRisk, aiUpdatedAt } },
                        { upsert: true }
                    ).catch(() => {});
                }

                // 📢 1. แจ้งเตือนช่อง TREND (Golden Cross / Death Cross) — กระชับ อ่านไว
                if (trendChanged && isMarketOpen(symbol) && data.isHalal) {
                    const title = data.trend === 'UPTREND'
                        ? '🚀 <b>[TREND] Golden Cross (ต้นรอบขาขึ้น)</b>'
                        : '⚠️ <b>[TREND] Death Cross (เตือนภัยขาลง)</b>';
                    await sendTelegram('TREND',
                        `${title}\n` +
                        `${flag} <b>${symbol}</b> (${data.name})\n` +
                        `💰 ราคา: ${curr}${data.price} | RSI: ${data.rsi}\n` +
                        `📊 EMA50: ${curr}${data.ema50} | EMA200: ${curr}${data.ema200}\n` +
                        `🕌 หนี้: ${data.debtRatio}%\n` +
                        `🧠 <i>${aiSummary}</i>`
                    );
                }

                // 📢 2. แจ้งเตือนช่อง RSI (Oversold / Overbought / 🔥 SUPER BUY) — กระชับ อ่านไว
                const rsiState = determineRsiState(data.rsi);
                const lastRsiState = rsiStates[symbol];

                if (rsiState !== 'NEUTRAL') {
                    if (rsiState !== lastRsiState && isMarketOpen(symbol) && data.isHalal) {
                        const isSuper = data.trend === 'UPTREND' && (rsiState === 'BUY' || rsiState === 'STRONG_BUY');
                        let title = '';
                        let advice = '';

                        if (isSuper) {
                            title = '🔥 <b>[SUPER BUY] เทรนด์ใหญ่ขาขึ้น + RSI ย่อถูกจัด!</b>';
                            advice = 'จังหวะทอง (Confluence): EMA ขาขึ้นและราคาย่อโซนถูก พิจารณาแบ่งไม้เข้าซื้อ';
                        } else if (rsiState === 'STRONG_BUY') {
                            title = '🚨 <b>[RSI] Strong Buy (ถูกจัด)</b>';
                            advice = 'ราคาย่อลึกมาก พิจารณาทยอยสะสม';
                        } else if (rsiState === 'BUY') {
                            title = '🟢 <b>[RSI] Buy (โซนราคาถูก)</b>';
                            advice = 'ราคาอ่อนตัวลงมาในจุดได้เปรียบ';
                        } else if (rsiState === 'SELL') {
                            title = '🟠 <b>[RSI] Take Profit (ราคาเริ่มตึง)</b>';
                            advice = 'มีหุ้นพิจารณาแบ่งขายล็อกกำไร งดไล่ราคา';
                        } else if (rsiState === 'STRONG_SELL') {
                            title = '💰 <b>[RSI] Strong Take Profit (ตึงจัด)</b>';
                            advice = 'ราคาพุ่งตึงมาก แนะนำแบ่งขายทำกำไร';
                        }

                        const trendTag = data.trend === 'UPTREND' ? '📈 ขาขึ้น' : '📉 ขาลง';
                        await sendTelegram('RSI',
                            `${title}\n` +
                            `${flag} <b>${symbol}</b> (${data.name})\n` +
                            `💰 ราคา: ${curr}${data.price} | RSI: <b>${data.rsi}</b> | เทรนด์: ${trendTag}\n` +
                            `🕌 หนี้: ${data.debtRatio}%\n` +
                            `💡 ${advice}`
                        );
                        rsiStates[symbol] = rsiState;
                    }
                } else if (lastRsiState && lastRsiState !== 'NEUTRAL') {
                    rsiStates[symbol] = 'NEUTRAL';
                }

                cacheData[symbol] = data;
                initProgress = i + 1;
                console.log(`✅ ${symbol} (${initProgress}/${WATCHLIST.length}) | ${data.trend} | RSI: ${data.rsi} | หนี้: ${data.debtRatio}%`);
            } catch (err) {
                console.log(`⚠️ ดึงข้อมูล ${symbol} พลาด: ${err.message}`);
            }
            await delay(1500);
        }
        isReady = true;
        console.log(`✅ [All-in-One] สแกนครบทั้ง ${WATCHLIST.length} บริษัท 100% พร้อมให้บริการ!`);
    } finally {
        isUpdating = false;
    }
}

// 🚑 ระบบ Health Check ส่งเข้าช่อง TREND
cron.schedule('0 10 * * 1-5', () => {
    sendTelegram('TREND', '✅ <b>[Health Check - ตลาดไทย]</b> บอท All-in-One ตื่นอยู่ครับ! เริ่มสแกน SET 🇹🇭');
}, { scheduled: true, timezone: 'Asia/Bangkok' });

cron.schedule('30 21 * * *', () => {
    sendTelegram('TREND', '✅ <b>[Health Check - ตลาดอเมริกา]</b> บอท All-in-One ตื่นอยู่ครับ! เตรียมสแกน US 🇺🇸');
}, { scheduled: true, timezone: 'Asia/Bangkok' });

// 🌐 Public Endpoints (Guest Mode — ทุกคนดูข้อมูลหุ้นได้โดยไม่ต้องใส่ PIN)
app.get('/', (req, res) => {
    res.send(`🚀 Halal Trend PRO All-in-One Backend (36 Tickers · EMA 50/200 + RSI Wilder's · AI: ${activeGeminiModel || GEMINI_MODELS[0]} · Cloud Sync: ${SYNC_PIN ? 'PIN Protected' : 'Not Configured'}) ทำงานปกติ!`);
});

app.get('/api/stocks', (req, res) => {
    res.json({
        isReady,
        progress: initProgress,
        total: WATCHLIST.length,
        data: Object.values(cacheData)
    });
});

// ☁️ Cloud Sync Endpoints (เฉพาะเจ้าของที่กรอกรหัส PIN ถูกต้องเท่านั้น)
app.get('/api/portfolio', requireSyncPin, async (req, res) => {
    if (mongoose.connection.readyState !== 1) {
        return res.status(503).json({
            ok: false,
            error: 'ฐานข้อมูล MongoDB ยังไม่พร้อมเชื่อมต่อ'
        });
    }

    try {
        const doc = await UserPortfolio.findOne({ ownerKey: 'primary' }).lean();
        if (!doc) {
            return res.json({ ok: true, exists: false, data: null });
        }
        return res.json({
            ok: true,
            exists: true,
            data: {
                portfolio: doc.portfolio || {},
                holdings: doc.holdings || {},
                favorites: Array.isArray(doc.favorites) ? doc.favorites : [],
                purificationLogs: Array.isArray(doc.purificationLogs) ? doc.purificationLogs : [],
                updatedAt: doc.updatedAt || 0
            }
        });
    } catch (err) {
        console.error('❌ โหลดพอร์ตจาก MongoDB พลาด:', err.message);
        return res.status(500).json({ ok: false, error: 'โหลดข้อมูลจากฐานข้อมูลไม่สำเร็จ' });
    }
});

app.put('/api/portfolio', requireSyncPin, async (req, res) => {
    if (mongoose.connection.readyState !== 1) {
        return res.status(503).json({
            ok: false,
            error: 'ฐานข้อมูล MongoDB ยังไม่พร้อมเชื่อมต่อ'
        });
    }

    try {
        const body = req.body || {};
        const cleanPortfolio = (body.portfolio && typeof body.portfolio === 'object' && !Array.isArray(body.portfolio))
            ? body.portfolio
            : {};
        const cleanHoldings = (body.holdings && typeof body.holdings === 'object' && !Array.isArray(body.holdings))
            ? body.holdings
            : {};
        const cleanFavorites = Array.isArray(body.favorites)
            ? body.favorites.filter(t => typeof t === 'string').slice(0, 60)
            : [];
        const cleanLogs = Array.isArray(body.purificationLogs)
            ? body.purificationLogs.slice(0, 50)
            : [];
        const updatedAt = Date.now();

        await UserPortfolio.findOneAndUpdate(
            { ownerKey: 'primary' },
            {
                $set: {
                    ownerKey: 'primary',
                    portfolio: cleanPortfolio,
                    holdings: cleanHoldings,
                    favorites: cleanFavorites,
                    purificationLogs: cleanLogs,
                    updatedAt
                }
            },
            { upsert: true, new: true }
        );

        return res.json({ ok: true, updatedAt });
    } catch (err) {
        console.error('❌ บันทึกพอร์ตลง MongoDB พลาด:', err.message);
        return res.status(500).json({ ok: false, error: 'บันทึกข้อมูลลงฐานข้อมูลไม่สำเร็จ' });
    }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
    console.log(`🚀 All-in-One Server พร้อมที่พอร์ต ${PORT}`);
    sendTelegram('TREND', '🚀 <b>Halal Trend PRO (All-in-One)</b> เริ่มทำงานแล้ว! (ช่องนี้รับแจ้งเตือนเทรนด์ใหญ่ EMA 50/200 & Health Check)');
    if (TG_CHANNELS.RSI.token !== TG_CHANNELS.TREND.token || TG_CHANNELS.RSI.chatId !== TG_CHANNELS.TREND.chatId) {
        sendTelegram('RSI', '🚀 <b>Halal Trend PRO (All-in-One)</b> เริ่มทำงานแล้ว! (ช่องนี้รับแจ้งเตือนจังหวะ RSI & 🔥 SUPER BUY)');
    }
    updateAllStocks();
    setInterval(updateAllStocks, 15 * 60 * 1000);
});
