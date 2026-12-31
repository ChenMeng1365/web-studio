//! 把 ⚖️ 图标（icon.ico）编进 exe 资源：资源管理器 / 任务栏 / 快捷方式均显示该图标。
//! rc.exe 缺失时只告警不中断（图标缺失，但程序照常构建）。

fn main() {
    #[cfg(windows)]
    {
        println!("cargo:rerun-if-changed=icon.ico");
        let mut res = winres::WindowsResource::new();
        res.set_icon("icon.ico");
        if let Err(e) = res.compile() {
            println!("cargo:warning=图标资源编译失败（rc.exe 不可用？）：{e}");
        }
    }
}
