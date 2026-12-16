#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""启动入口。页面在 frontend/，服务实现在 backend/。"""
import os
import sys

_BACKEND = os.path.join(os.path.dirname(os.path.abspath(__file__)), "backend")
if _BACKEND not in sys.path:
    sys.path.insert(0, _BACKEND)

from server import main


if __name__ == "__main__":
    main()
