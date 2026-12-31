// 临时调试：确认 encoding_rs 的 GBK 编码路径
#[test]
fn gbk_encode_probe() {
    for ch in ['你', '好', 'é', '🙂', 'A'] {
        let mut tmp = [0u8; 4];
        let s: &str = ch.encode_utf8(&mut tmp);
        let (cow, _, had) = encoding_rs::GBK.encode(s);
        println!("{:?} -> had_errors={} bytes={:02X?}", ch, had, &cow[..]);
    }
}
