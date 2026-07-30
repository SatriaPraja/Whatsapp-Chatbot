import 'dotenv/config';
import pkg from 'whatsapp-web.js';
import QRCodeTerminal from 'qrcode-terminal';
import { GoogleSpreadsheet } from 'google-spreadsheet';
import { JWT } from 'google-auth-library';
import fs from 'fs';
import path from 'path';
import config from './config.js';
import { normalizePhoneNumber } from './utils.js';
import { v4 as uuidv4 } from 'uuid';
import PDFDocument from 'pdfkit';
import axios from 'axios';
import QRCode from 'qrcode';



const { Client, LocalAuth, MessageMedia } = pkg;

// =========================
// WHATSAPP CLIENT
// =========================
const client = new Client({
    authStrategy: new LocalAuth({ dataPath: config.SESSION_DIR_NAME }),
    puppeteer: {
        headless: false,
        args: ['--no-sandbox', '--disable-setuid-sandbox']
    }
});

const cart = {};          // keranjang user
const tempOrder = {};     // menyimpan menu sebelum qty

client.on('qr', qr => QRCodeTerminal.generate(qr, { small: true }));
client.on('ready', () => console.log('Bot ready!'));

// =========================
// GOOGLE SPREADSHEET
// =========================
const creds = JSON.parse(fs.readFileSync(config.CREDENTIALS_PATH, 'utf8'));
const serviceAccountAuth = new JWT({
    email: creds.client_email,
    key: creds.private_key,
    scopes: ['https://www.googleapis.com/auth/spreadsheets'],
});
const doc = new GoogleSpreadsheet(config.SPREADSHEET_ID, serviceAccountAuth);
await doc.loadInfo();
console.log(`Spreadsheet loaded: ${doc.title}`);
const menuSheet = doc.sheetsByIndex[0];
const historySheet = doc.sheetsByIndex[1];

// ==========================
// PAYMENT STORAGE
// ==========================
const XENDIT_SECRET_KEY = process.env.XENDIT_SECRET_KEY;
const paymentReferences = {};

// ==========================
// FORMAT RUPIAH
// ==========================
function formatCurrency(num) {
    return new Intl.NumberFormat("id-ID", { style: "currency", currency: "IDR" }).format(num);
}

// ==========================
// CREATE QRIS DYNAMIC
// ==========================
async function createQrisOrder(orderId, amount, userId, items, chatId, client) {
    const referenceId = `order_${orderId}_${Date.now()}`;
    try {
        const payload = {
            reference_id: referenceId,
            type: "DYNAMIC",
            currency: "IDR",
            amount: amount,
            expires_at: new Date(Date.now() + 3600 * 1000).toISOString()
        };

        const res = await axios.post("https://api.xendit.co/qr_codes", payload, {
            auth: { username: XENDIT_SECRET_KEY, password: "" },
            headers: { "api-version": "2022-07-31" }
        });

        const qrisString = res.data.qr_string;
        const xenditId = res.data.id;

        // simpan pending
        paymentReferences[chatId] = { type: "QRIS", xenditId, amount, orderId, items, chatId, userId, qrString: qrisString, createdAt: new Date() };

        // generate file QR
        const filePath = `./qris_${chatId}.png`;
        await QRCode.toFile(filePath, qrisString, { width: 350 });
        const media = MessageMedia.fromFilePath(filePath);

        await client.sendMessage(chatId, media, {
            caption: `*🔗 QRIS Pembayaran*\nOrder ID: ${orderId}\nTotal: ${formatCurrency(amount)}\n\nSilakan scan QR untuk membayar.\nKetik *cek status* untuk mengetahui status pembayaran.`
        });

        fs.unlinkSync(filePath);
    } catch (err) {
        console.error("Gagal membuat QRIS:", err.response?.data || err.message);
        await client.sendMessage(chatId, "⚠ Gagal membuat QRIS. Coba lagi.");
    }
}

// ==========================
// CHECK PAYMENT STATUS
// ==========================


// ==========================
// POLLING PENDING PAYMENTS
// ==========================
async function checkPendingPayments() {
    for (const chatId in paymentReferences) {
        const data = paymentReferences[chatId];
        const status = await checkPaymentStatus(chatId, data);

        if (status === "PAID") {
            const rows = await historySheet.getRows();
            rows.forEach(r => { if (r.order_id == data.orderId) { r.status = "PAID"; r.save(); } });

            const pdfPath = await generateInvoicePDF(data.orderId, data.items, data.amount, data.userId);
            const media = MessageMedia.fromFilePath(pdfPath);
            await client.sendMessage(chatId, media);
            await client.sendMessage(chatId, `🎉 *Pembayaran Berhasil!*\nPesanan Anda sedang diproses.\nTerima kasih!`);
            delete paymentReferences[chatId];
        }
       
    }
}
async function checkPaymentStatus(chatId, data) {
    try {
        const res = await axios.get(`https://api.xendit.co/qr_codes/${data.xenditId}`, {
            auth: { username: XENDIT_SECRET_KEY, password: "" },
            headers: { "api-version": "2022-07-31" }
        });
        if (res.data.status === "COMPLETED") return "PAID";
        if (res.data.status === "ACTIVE") return "ACTIVE";
        return "INACTIVE";
    } catch (err) {
        console.error("Error cek status:", err.response?.data || err.message);
        return "ERROR";
    }
}



// =========================
// FUNCTIONS
// =========================
async function getMenu() {
    const rows = await menuSheet.getRows();
    return rows.map((row, i) => ({
        code: String.fromCharCode(65 + i), // A, B, C...
        name: row._rawData[1] ?? 'Unknown',
        price: parseInt(row._rawData[2]) || 0,
        stok: parseInt(row._rawData[3]) || 0
    }));
}

async function showMenu(chatId) {
    const menu = await getMenu();
    let text = '🍽 Daftar Menu Makanan\n=============================\n';
    menu.forEach(m => {
        text += `${m.code}. ${m.name} - Rp${m.price.toLocaleString()} \n`;
    });
    text += '=============================\n';
    text += 'Ketik huruf makanan untuk memilih.\n0 untuk kembali ke menu utama.';
    await client.sendMessage(chatId, text);
}

async function showMainMenu(chatId) {
    let mainMenu = '📋 Menu Utama\n';
    mainMenu += '1️⃣ Katalog\n';
    mainMenu += '2️⃣ Keranjang\n';
    mainMenu += '3️⃣ Bayar / Checkout\n';
    mainMenu += '️4️⃣ Riwayat Pesanan\n\n';
    mainMenu += 'Silakan ketik nomor menu.';
    await client.sendMessage(chatId, mainMenu);
}

async function sendOrderReceipt(chatId, userId, orderId, cartItems, subtotal, payment = null) {
    // Hitung total item
    let itemsText = '';
    cartItems.forEach((item, i) => {
        const itemSubtotal = (item.price || 0) * (item.qty || 0);
        itemsText += `${item.qty} x ${item.name} Rp ${itemSubtotal.toLocaleString()}\n`;
    });

    // Total pembayaran dan kembalian
    let paymentText = '';
    if (payment !== null && !isNaN(payment)) {
        const change = payment - subtotal;
        paymentText = `Pembayaran: Rp ${payment.toLocaleString()}\nKembalian: Rp ${change.toLocaleString()}\n`;
    } else {
        paymentText = 'Pembayaran: -\nKembalian: -\n';
    }

    const message = `
Halo Sobat MasOrder, ${userId}

Terimakasih sudah berbelanja

Berikut rincian belanja:

Invoice: MasOrder.id

Nomor Invoice: ${orderId}
Tanggal: ${new Date().toLocaleDateString()}

${itemsText}
Total: Rp ${subtotal.toLocaleString()}



Terima kasih telah berbelanja di MasOrder.id!

Cek katalog menarik di masorder.id

Jangan lupa ajak teman teman untuk daftar di masorder.id
`;

    // Hanya kirim teks receipt di sini (PDF dikirim terpisah di blok checkout)
    await client.sendMessage(chatId, message);
}

// =========================
// GENERATE PDF INVOICE
// =========================
async function generateInvoicePDF(orderId, cartItems, subtotal, userId) {
    return new Promise((resolve, reject) => {
        try {
            const invoicesDir = path.join('.', 'invoices');
            if (!fs.existsSync(invoicesDir)) fs.mkdirSync(invoicesDir, { recursive: true });

            const pdfDoc = new PDFDocument({ size: 'A4', margin: 50, layout: 'portrait' });
            const filePath = path.join(invoicesDir, `invoice_${orderId}.pdf`);
            const stream = fs.createWriteStream(filePath);
            pdfDoc.pipe(stream);

            // ========================
            // HEADER / JUDUL
            // ========================
            const logoPath = path.join('./assets', 'logo.png');
            if (fs.existsSync(logoPath)) {
                try { pdfDoc.image(logoPath, 50, 40, { width: 80 }); } catch (e) { /* ignore image errors */ }
            }

            pdfDoc.fontSize(20).font('Helvetica-Bold').text('MasOrder.id INVOICE', { align: 'center' });
            pdfDoc.moveDown();
            pdfDoc.moveTo(50, 100).lineTo(545, 100).stroke();

            // ========================
            // INFORMASI ORDER
            // ========================
            pdfDoc.fontSize(12).font('Helvetica');
            pdfDoc.text(`Order ID: ${orderId}`, 50, 110);
            pdfDoc.text(`User ID: ${userId}`, 50, 130);
            pdfDoc.text(`Tanggal: ${new Date().toLocaleString()}`, 50, 150);

            // ========================
            // TABEL HEADER
            // ========================
            const tableTop = 180;
            pdfDoc.font('Helvetica-Bold');
            pdfDoc.text('No', 50, tableTop, { width: 40 });
            pdfDoc.text('Menu', 90, tableTop, { width: 250 });
            pdfDoc.text('Qty', 340, tableTop, { width: 50, align: 'right' });
            pdfDoc.text('Harga', 400, tableTop, { width: 80, align: 'right' });
            pdfDoc.text('Subtotal', 480, tableTop, { width: 80, align: 'right' });
            pdfDoc.moveTo(50, tableTop + 20).lineTo(545, tableTop + 20).stroke();
            pdfDoc.font('Helvetica');

            // ========================
            // TABEL ITEM
            // ========================
            let y = tableTop + 30;
            cartItems.forEach((item, i) => {
                pdfDoc.text(i + 1, 50, y, { width: 40 });
                pdfDoc.text(item.name, 90, y, { width: 250 });
                pdfDoc.text(item.qty, 340, y, { width: 50, align: 'right' });
                pdfDoc.text((item.price || 0).toLocaleString(), 400, y, { width: 80, align: 'right' });
                pdfDoc.text(((item.price || 0) * (item.qty || 0)).toLocaleString(), 480, y, { width: 80, align: 'right' });
                y += 25;
                // set stroke color safely
                try {
                    pdfDoc.moveTo(50, y - 5).lineTo(545, y - 5).stroke();
                } catch (e) { /* ignore stroke color issues */ }
            });

            // ========================
            // TOTAL
            // ========================
            pdfDoc.font('Helvetica-Bold').fontSize(14);
            pdfDoc.text(`Total: Rp${subtotal.toLocaleString()}`, 50, y + 20, { align: 'right' });

            // ========================
            // FOOTER
            // ========================
            pdfDoc.fontSize(10).font('Helvetica');
            pdfDoc.text('Terima kasih telah memesan!', 50, 750, { align: 'center' });
            pdfDoc.text('Follow kami di Instagram @MasOrder.id', 50, 765, { align: 'center' });

            pdfDoc.end();
            stream.on('finish', () => resolve(filePath));
            stream.on('error', (err) => reject(err));
        } catch (err) {
            reject(err);
        }
    });
}

// =========================
// MESSAGE HANDLER
// =========================
client.on('message', async message => {
    try {
        const chatId = message.from;
        const text = message.body.trim().toUpperCase();
        const userId = normalizePhoneNumber(chatId);

        if (!cart[userId]) cart[userId] = [];

        // MODE INPUT QTY
        if (tempOrder[userId] && typeof tempOrder[userId] === 'object') {
            const qty = parseInt(text);
            if (isNaN(qty)) return client.sendMessage(chatId, '⚠ Masukkan angka valid.');
            if (qty <= 0 || qty > tempOrder[userId].stok)
                return client.sendMessage(chatId, `⚠ Jumlah tidak valid (maks: ${tempOrder[userId].stok})`);

            const selected = tempOrder[userId];
            const existing = cart[userId].find(c => c.name === selected.name);
            if (existing) existing.qty += qty;
            else cart[userId].push({ ...selected, qty });

            await client.sendMessage(chatId,
                `🛒 ${selected.name} x${qty} ditambahkan ke keranjang.\n0 untuk kembali ke menu utama.`
            );
            tempOrder[userId] = null;
            return;
        }

        // MENU UTAMA
        if (text === '0') { tempOrder[userId] = null; return showMainMenu(chatId); }
        if (text === '1') { tempOrder[userId] = 'SELECT_MENU'; return showMenu(chatId); }
        if (text === '2') {
            if (cart[userId].length === 0) return client.sendMessage(chatId, '🛒 Keranjang kosong.');
            const items = cart[userId].map(c => `${c.name} x${c.qty} - Rp${(c.price * c.qty).toLocaleString()}`).join('\n');
            const total = cart[userId].reduce((a, b) => a + (b.price || 0) * (b.qty || 0), 0);
            return client.sendMessage(chatId, `🛒 Keranjang:\n${items}\n\nTotal: Rp${total.toLocaleString()}\n0 untuk kembali.`);
        }


    // Simpan ke Google Sheet status PENDING
if (text === '3') {
    if (cart[userId].length === 0) {
        await client.sendMessage(chatId, 'Keranjang masih kosong.');
        return;
    }

    // Checkout
    const orderId = uuidv4();
    const subtotal = cart[userId].reduce((a, b) => a + (b.price || 0) * (b.qty || 0), 0);
    const now = new Date().toLocaleString();

    // Simpan ke Google Sheet status PENDING
if (text === '3') {
    if (cart[userId].length === 0) {
        await client.sendMessage(chatId, 'Keranjang masih kosong.');
        return;
    }

    // Checkout
    const orderId = uuidv4();
    const subtotal = cart[userId].reduce((a, b) => a + (b.price || 0) * (b.qty || 0), 0);
    const now = new Date().toLocaleString();

    // Simpan ke Google Sheet status PENDING
    for (let c of cart[userId]) {
        await historySheet.addRow({
            user_id: userId,
            order_id: orderId,
            order_subtotal: subtotal,
            order_harga: c.price,
            order_qty: c.qty,
            order_menu: c.name,
            status: 'PENDING',
            tanggal: now
        });
    }

    await client.sendMessage(chatId,
        `🛒 *Checkout Berhasil*\n` +
        `Total: Rp ${subtotal}\n\n` +
        `🔗 Kami buatkan QRIS untuk pembayaran...`
    );

    // Panggil QRIS
    await createQrisOrder(
        orderId,
        subtotal,
        userId,
        cart[userId],
        chatId,
        client
    );

    cart[userId] = [];

    // Fungsi cek pembayaran
    const checkPayment = async () => {
        const data = paymentReferences[chatId];
        if (!data) return false;

        const status = await checkPaymentStatus(chatId, data);

        if (status === "INACTIVE") { // Sudah dibayar
            // Update sheet
            const rows = await historySheet.getRows();
            rows.forEach(r => {
                if (r.order_id == data.orderId) {
                    r.status = "PAID";
                    r.save();
                }
            });

            // Kirim PDF invoice
            const pdfPath = await generateInvoicePDF(data.orderId, data.items, data.amount, data.userId);
            const media = MessageMedia.fromFilePath(pdfPath);
            await client.sendMessage(chatId, media);

            // Kirim receipt teks
            await sendOrderReceipt(chatId, data.userId, data.orderId, data.items, data.amount);

            await client.sendMessage(chatId, `🎉 *Pembayaran Berhasil!*\nPesanan Anda sedang diproses.\nTerima kasih!`);

            delete paymentReferences[chatId];
            return true; // Berhasil dibayar
        } else if (status === "ACTIVE") {
            console.log(`Menunggu pembayaran order ${data.orderId}...`);
            return false;
        }
    };

    // Cek pertama kali langsung
    

    // Lanjut polling setiap 10 detik
    const pollingInterval = setInterval(async () => {
        const paidNow = await checkPayment();
        if (paidNow) clearInterval(pollingInterval);
    }, 10000); // 10 detik
}




    return;
}






    

// PILIH MENU UTAMA
if (text === '4') {
    return showUserHistory(chatId, userId);
}

        // PILIH MENU KATALOG (A/B/C/...)
        if (tempOrder[userId] === 'SELECT_MENU') {
            const menu = await getMenu();
            const choice = menu.find(m => m.code === text);
            if (!choice) return client.sendMessage(chatId, '⚠ Kode menu tidak valid. Ketik 0.');
            tempOrder[userId] = choice;
            return client.sendMessage(chatId, `Anda memilih ${choice.name}.\nMasukkan jumlah:`);
        }

        await showMainMenu(chatId);
    } catch (err) {
        console.error('Unhandled message handler error:', err);
    }
});
// =========================
// SHOW HISTORY USER
// =========================
async function showUserHistory(chatId, userId) {
    try {
        const rows = await historySheet.getRows();

        console.log('UserId:', userId);
        console.log('Total rows in sheet:', rows.length);

        // Filter rows by userId (_rawData)
        const userRows = rows.filter(r => String(r._rawData[0]).trim() === String(userId).trim());
        console.log('Matching rows:', userRows.length);

        if (userRows.length === 0) {
            await client.sendMessage(chatId, "📄 Anda belum memiliki riwayat order.");
            return;
        }

        let message = "📄 Riwayat Pesanan Anda:\n=============================\n";

        const groupedOrders = {};
        userRows.forEach(r => {
            const orderId = r._rawData[1];       // order_id
            if (!groupedOrders[orderId]) groupedOrders[orderId] = [];
            groupedOrders[orderId].push(r);
        });

        Object.entries(groupedOrders).forEach(([orderId, items], idx) => {
            message += `${idx + 1}. Order ID: ${orderId}\n`;
            let subtotal = 0;
            items.forEach(item => {
                const harga = parseInt(item._rawData[3]) || 0; // order_harga
                const qty   = parseInt(item._rawData[4]) || 0; // order_qty
                const itemTotal = harga * qty;
                subtotal += itemTotal;

                const menu = item._rawData[5]; // order_menu
                message += `   Menu: ${menu} x${qty} - Rp${itemTotal.toLocaleString()}\n`;
            });

            const status = items[0]._rawData[6]; // status
            const tanggal = items[0]._rawData[7]; // tanggal

            message += `   Subtotal Order: Rp${subtotal.toLocaleString()}\n`;
            message += `   Status: ${status}\n`;
            message += `   Tanggal: ${tanggal}\n`;
            message += "-----------------------------\n";
        });

        await client.sendMessage(chatId, message);

    } catch (err) {
        console.error('Error fetch user history:', err);
        await client.sendMessage(chatId, '⚠ Gagal mengambil history order.');
    }
}




// =========================
// START BOT
// =========================
client.initialize();
// Cek pembayaran setiap 15 detik
setInterval(async () => {
    try {
        await checkPendingPayments();
    } catch (err) {
        console.error('Error polling payments:', err);
    }
}, 15000);