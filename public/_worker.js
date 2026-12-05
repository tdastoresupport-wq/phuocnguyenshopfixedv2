/**
 * Cloudflare Pages Advanced Mode Worker Entry Point
 * 
 * Tệp này cho phép Phước Nguyễn Store hoạt động trọn vẹn (Backend API, D1 Health Check,
 * Admin Route Guard và Static Assets) ngay cả khi được triển khai qua Cloudflare Pages.
 * Tái xuất (re-export) nguyên vẹn router và logic từ Cloudflare Worker chuẩn: src/worker.js.
 */
export { default } from "../src/worker.js";
