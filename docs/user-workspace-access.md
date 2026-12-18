# Akses ruang kerja dan menu

Super Admin mengatur paket role serta akses setiap pengguna melalui Easy Recap > User Management. Role adalah paket awal; setelah disesuaikan, izin workspace/menu pengguna menjadi acuan untuk UI dan API. Akses menu mencakup seluruh tindakan di dalam menu, tanpa matriks lihat/tambah/edit/hapus terpisah. Pengelolaan pengguna, role, dan izin tetap khusus Super Admin.

## Paket awal

| Role | Easy Recap | Command |
| --- | --- | --- |
| Super Admin | Semua menu, termasuk User Management | Semua menu yang tersedia |
| Finance | Dashboard, Faktur Penjualan, Penerimaan Penjualan | Dashboard |
| Viewer | Dashboard | Dashboard |

Super Admin selalu memiliki akses penuh. Akun sendiri tidak dapat diturunkan role-nya, dinonaktifkan, atau dihapus dari halaman pengelolaan pengguna. Settings dan Audit Log dapat diberikan kepada non-Super Admin seperti menu lainnya; Settings mencakup konfigurasi koneksi dan akun penerimaan. Settings dan Audit Log saat ini merupakan fitur bersama: akses menu tersebut pada salah satu workspace mengizinkan API fitur bersama yang sama. Navigasi workspace lain tetap tersembunyi sesuai grant. Dashboard Command yang masih berupa placeholder tetap mengikuti ketersediaan produk saat ini.

Pengguna lama tanpa baris kebijakan tetap memakai paket role. Kebijakan eksplisit `[]` berarti tidak memiliki akses ruang kerja, bukan kembali ke paket role. Login tetap tersedia agar pengguna melihat penjelasan untuk menghubungi Super Admin dan dapat keluar akun. Akun Saya tersedia dalam workspace yang diberikan; notifikasi invoice hanya dimuat bila Faktur Penjualan diizinkan. Dashboard mengikuti akses menunya sendiri; izin Dashboard tidak memberikan izin membuka atau mengubah detail faktur/penerimaan.

## Penyimpanan dan API

- Migration `0006_user_workspace_access.sql` menambah `user_access_policies` tanpa mengubah kolom pengguna atau riwayat migrasi sebelumnya.
- Jalankan `npm run db:migrate` sebelum backend baru dijalankan. Migration ini sudah diterapkan pada database pengembangan lokal saat implementasi, bukan production.
- `/me` dan daftar `/users` menyertakan `access: [{ workspace, menus }]` serta `accessVersion`.
- Buat pengguna dapat menyertakan `access`. Jika tidak dikirim, paket role dipakai.
- Edit dengan akses kustom mengirim `role`, `active`, `access`, dan `accessVersion`. Versi kedaluwarsa menghasilkan HTTP 409 agar perubahan Super Admin lain tidak tertimpa. Workspace/menu duplikat atau tidak sesuai katalog ditolak.
- Klien lama yang hanya mengirim `role`/`active` tetap didukung. Role tidak berubah: izin saat ini dipertahankan. Role berubah: izin kembali ke paket role baru.
- Pengubahan akses mencabut sesi target dan mencatat role serta izin sebelum/sesudah dalam audit tanpa password.

Katalog backend berada di `src/config/access.ts`, katalog frontend di `src/lib/access.ts`. Tambahkan menu baru yang benar-benar tersedia pada kedua katalog, route guard backend, dan navigasi/frontend guard. Payment Voucher belum termasuk dalam perubahan ini.

## Pengamanan transaksi

API memeriksa kebijakan terbaru pada setiap request, termasuk daftar, detail, dokumen sumber, konfigurasi, dan aksi. Service mutasi memeriksa kembali izin di bawah penguncian pengguna sebelum mengubah data. Worker memeriksa izin operator saat memproses pekerjaan dan sebelum mengklaim pengiriman aktual. Antrean yang kehilangan operator atau izin berhenti dengan status gagal dan alasan akses, sehingga operator berwenang dapat memeriksa dan mengirim ulang. Pengiriman yang sudah dimulai ke Accurate tetap mengikuti mekanisme verifikasi/idempotensi yang ada.

## Validasi

`test/user-access.test.ts` mencakup paket lama, akses kosong, akses khusus per menu, isolasi workspace, delegasi Settings, larangan pengelolaan pengguna, versi akses, pencabutan sesi, dan penahanan worker. Frontend `tests/e2e/user-access.spec.ts` mencakup form desktop/mobile, paket role, simpan gagal, login sesuai grant, menu tersembunyi, URL terlarang dengan CTA kembali, dan akun tanpa akses. Semua pengujian transaksi memakai database sementara dan vendor simulasi.
