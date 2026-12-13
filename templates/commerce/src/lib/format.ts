import type { OrderStatus, PaymentStatus, ReturnStatus } from '../shared/contracts';
import { currentLocale } from './language';
const idrFormatter = new Intl.NumberFormat('id-ID', { style: 'currency', currency: 'IDR', maximumFractionDigits: 0 });
const dateTimeFormatters = new Map<string, Intl.DateTimeFormat>();
const shortDateFormatters = new Map<string, Intl.DateTimeFormat>();
export const money = (value: number) => idrFormatter.format(value);
export const dateTime = (value: string) => {
  const locale = currentLocale();
  let fmt = dateTimeFormatters.get(locale);
  if (!fmt) { fmt = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }); dateTimeFormatters.set(locale, fmt); }
  return fmt.format(new Date(value));
};
export const shortDate = (value: string) => {
  const locale = currentLocale();
  let fmt = shortDateFormatters.get(locale);
  if (!fmt) { fmt = new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short' }); shortDateFormatters.set(locale, fmt); }
  return fmt.format(new Date(value));
};
export const orderLabels: Record<OrderStatus, string> = { awaiting_payment: 'Menunggu pembayaran', confirmed: 'Siap diproses', processing: 'Sedang disiapkan', shipped: 'Dalam pengiriman', completed: 'Selesai', cancelled: 'Dibatalkan' };
export const paymentLabels: Record<PaymentStatus, string> = { unpaid: 'Belum dibayar', pending: 'Menunggu pembayaran', pending_verification: 'Perlu dicek', paid: 'Lunas', failed: 'Pembayaran gagal', refund_due: 'Perlu pengembalian dana', refunded: 'Dana dikembalikan' };
export const returnLabels: Record<ReturnStatus, string> = { none: '', requested: 'Retur diajukan', approved: 'Retur disetujui', rejected: 'Retur ditolak', received: 'Barang retur diterima', refunded: 'Dana dikembalikan' };
export const levelLabels = { catalog: 'Katalog', whatsapp: 'Keranjang + WhatsApp', store: 'Toko', advanced: 'Toko lengkap' };
export function downloadCsv(filename: string, rows: (string | number)[][]) {
  const csv = rows.map(row => row.map(value => { const text = String(value); return `"${/^[=+@\-]/.test(text) ? "'" : ''}${text.replaceAll('"', '""')}"`; }).join(',')).join('\r\n');
  const url = URL.createObjectURL(new Blob(['\ufeff', csv], { type: 'text/csv;charset=utf-8' }));
  const link = document.createElement('a'); link.href = url; link.download = filename; link.click(); URL.revokeObjectURL(url);
}
