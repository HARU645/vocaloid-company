// 이미 있는 CLI를 일꾼 전용 폴더에 복사하고 지금 쓸 버전으로 정한다. 하루가 평소 쓰는 설치는 건드리지 않는다.
//   node scripts/install-cli.mjs <agy|codex|claude> [원본 경로]
// CLI마다 다른 것은 원본의 기본 위치, 복사할 범위, 버전 폴더 안의 실행 파일 경로뿐이다(docs/m9-spec.md 8절).
console.error(`구현되지 않음: install-cli ${process.argv.slice(2).join(" ")}`);
process.exit(1);
