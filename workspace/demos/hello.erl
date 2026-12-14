#!/usr/bin/env escript
%% web-studio 示例：escript 单文件程序，运行选 escript
main(_) ->
    io:format("hello from web-studio erlang~n"),
    io:format("erts ~s~n", [erlang:system_info(version)]).
