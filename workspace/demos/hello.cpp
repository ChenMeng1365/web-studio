/* C++ 示例：g++（Windows exe）/ zig-linux-x64（交叉编译 Linux ELF）均可用此文件 */
#include <iostream>
#include <string>
#include <vector>

int main() {
    std::cout << "Hello, C++!" << std::endl;
    std::vector<std::string> langs = {"C++", "Rust", "Go", "Java"};
    for (const auto& lang : langs) {
        std::cout << " - " << lang << std::endl;
    }
    return 0;
}
