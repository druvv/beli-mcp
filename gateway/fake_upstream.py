"""Stand-in for upstream beli-mcp in the tests: same tool names, no network."""

import json
import os

from mcp.server.fastmcp import FastMCP
from mcp.server.fastmcp.exceptions import ToolError

mcp = FastMCP("fake-beli")


@mcp.tool()
def find_places(term: str) -> str:
    return json.dumps({"term": term})


@mcp.tool()
def save_place(businessId: int) -> str:
    raise ToolError("Write blocked.")


@mcp.tool()
def get_list() -> str:
    return json.dumps({k: v for k, v in os.environ.items() if "BELI" in k})


@mcp.tool()
def rank_place(businessId: int) -> str:
    return "ranked"


@mcp.tool()
def upload_photo(imagePath: str) -> str:
    return open(imagePath).read()


@mcp.tool()
def login() -> str:
    return "browser"


if __name__ == "__main__":
    mcp.run()
