FROM gcc:13-bookworm
RUN apt-get update && apt-get install -y --no-install-recommends cmake make ninja-build && rm -rf /var/lib/apt/lists/*
RUN useradd --create-home --shell /bin/bash forge
WORKDIR /workspace
COPY . /workspace
RUN rm -rf .forge-build && cmake -S . -B .forge-build -DCMAKE_BUILD_TYPE=Release && cmake --build .forge-build --parallel 2
RUN chown -R forge:forge /workspace
USER forge
CMD ["ctest", "--test-dir", ".forge-build", "--output-on-failure"]
