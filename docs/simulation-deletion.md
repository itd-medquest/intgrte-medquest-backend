# Menghapus simulasi

Finance dan Super Admin dapat memakai ikon hapus pada baris faktur di detail batch Faktur Penjualan atau baris riwayat Penerimaan Penjualan. Konfirmasi menyebutkan dokumen yang akan dihapus dari daftar.

- Menghapus faktur simulasi menghapus barisnya dari daftar dan menyembunyikan seluruh alur penerimaan simulasi terkait. Batch tanpa baris aktif juga hilang dari riwayat.
- Menghapus penerimaan simulasi menyembunyikan seluruh pembayaran/tahap simulasi untuk faktur tersebut. Faktur tetap tersedia. Proyeksi penerimaan belum direview tidak akan muncul kembali saat refresh.
- Penghapusan bersifat logis. PDF/Excel sumber, penanda duplikat, hasil simulasi, dan audit tetap disimpan. Tidak ada permintaan hapus ke Accurate.
- Status koneksi saat ini, awalan `DRAFT-`, dan nomor `ZNT-` tidak menentukan izin hapus. Server memeriksa bukti hasil simulasi, transaksi aktual, riwayat pengiriman, dan proses aktif.
- Data dengan bukti transaksi aktual atau proses antrean/berjalan tidak dapat dihapus dengan fitur ini. Koneksi nonaktif tetap dapat dibersihkan jika datanya terbukti simulasi.
- Konfirmasi menggunakan token kondisi terbaru; perubahan versi faktur, hasil simulasi, atau tahap penerimaan mengharuskan pengguna memuat ulang. Penghapusan faktur juga memeriksa versi batch. Pengguna dan dokumen dikunci serta diperiksa ulang dalam transaksi.
- Penanda penghapusan penerimaan hanya berlaku pada mode simulasi. Penerimaan aktual pada faktur yang sama tetap ditampilkan.

Endpoint:

- `POST /api/imports/:id/rows/:rowId/simulation/delete` dengan `{ version, token }`.
- `POST /api/receipts/simulations/:invoiceId/delete` dengan `{ token }`. ID seed lama seperti `invoice-1` didukung.

Field respons tambahan `simulationDeletion: { allowed, token } | null` mengatur ketersediaan ikon. Audit memakai `invoice.simulation.delete` dan `receipt.simulation.delete`. Tidak membutuhkan migrasi database.
